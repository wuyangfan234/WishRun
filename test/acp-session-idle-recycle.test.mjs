// @tier integration @area engine runtime todos
// #417 Engine sessions nobody uses are closed, those of a finished card at once, and the next message brings them back
// under the same id. The engine is test/fixtures/session-engine.mjs: real processes, one per open session as with Claude,
// and an answer that says how many prompts the session remembers.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAcpClient } from '../src/acp/client.mjs'
import { createIdleSessions, DEFAULT_IDLE_CLOSE_MS, idleCloseMs } from '../src/core/idle-sessions.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createTurnCommands } from '../src/harness/acp/turn-commands.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { setup as mergeKernel } from './helpers/merge-kernel.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const ENGINE = fileURLToPath(new URL('./fixtures/session-engine.mjs', import.meta.url))
const posix = { skip: process.platform === 'win32' && 'the process table is not read on Windows' }
const MINUTE = 60_000
// A zombie has ended, but signal 0 still reaches it: dash, the sh of Ubuntu, collects no child while it waits in `read`.
const alive = pid => {
  try { return /^\s*[^Z\s]/.test(execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' })) } catch (err) {
    if (err.status === 1) return false // no such process
    throw err // ps itself failed: that says nothing about the process
  }
}
// Before the clean-up signals a PID it read from a file: still a process of the fixture?
const ofFixture = pid => {
  try { return /sleep 600|session-engine/.test(execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })) } catch { return false }
}

/** Two directories to work in, the engine's own one, and the end of every process that is still running. */
function setup(t) {
  const { root, defer } = tempDir(t, 'ic-k417-')
  const dirs = Object.fromEntries(['engine', 'one', 'two'].map(name => [name, join(root, name)]))
  for (const dir of Object.values(dirs)) mkdirSync(dir)
  const pidOf = name => Number(readFileSync(join(dirs.engine, `${name}.pid`), 'utf8'))
  defer(async () => {
    const left = readdirSync(dirs.engine).filter(name => name.endsWith('.pid')).map(name => pidOf(name.slice(0, -4))).filter(ofFixture)
    for (const pid of left) process.kill(pid, 'SIGKILL')
    await waitUntil(() => !left.some(alive), 'no process left behind')
  })
  const logged = []
  const record = level => (msg, detail) => logged.push({ level, msg, ...detail })
  const frameLog = join(root, 'frames.jsonl')
  const frames = () => (existsSync(frameLog) ? readFileSync(frameLog, 'utf8').trim().split('\n').map(line => JSON.parse(line).frame) : [])
  return {
    root, defer, dirs, logged, frameLog, frames, pidOf,
    log: Object.fromEntries(['debug', 'info', 'warn', 'error'].map(level => [level, record(level)])),
    /** What the kernel asked the engine for, in order: [method, engine session id]. */
    calls: (...methods) => frames().filter(f => methods.includes(f.method) && f.id !== undefined).map(f => [f.method.slice('session/'.length), f.params.sessionId]),
    running: name => alive(pidOf(name)),
    tell: name => writeFileSync(join(dirs.engine, name), ''),
    untell: name => rmSync(join(dirs.engine, name)),
  }
}

const OPENING = ['session/new', 'session/resume', 'session/load', 'session/close']

function engineAdapter(box, { id = 'claude-acp', engine = 'claude-code', env = {}, timeouts = {}, ...opts } = {}) {
  const adapter = createAcpAdapter({
    log: box.log, cwd: box.root, frameLog: box.frameLog, env: { ENGINE_DIR: box.dirs.engine, INFINITE_CODE_FOLLOW_LOCAL: '0', ...env },
    manifest: {
      id, launch: { command: process.execPath, args: [ENGINE] },
      _meta: { 'infinite-code': {
        engine, permission: 'allow', mcp: { transport: 'http', ignoreAdvertisedCapability: true },
        timeouts: { cancelMs: 5000, exitGraceMs: 2000, ...timeouts }, capabilities: { resumeSession: true, loadSession: true },
      } },
    },
    ...opts,
  })
  box.defer(() => adapter.dispose())
  const events = []
  adapter.onUpdate(event => events.push(event))
  return Object.assign(Object.create(adapter), {
    events,
    /** A turn as the runtime runs it: open the session, prompt it. */
    async turn(sessionId, text, cwd = box.dirs.one) {
      const opened = await adapter.createSession({ sessionId, cwd })
      const from = events.length
      const { stopReason } = await adapter.prompt(sessionId, text)
      const [answer] = events.slice(from).filter(e => e.type === 'text.delta').map(e => e.text).join('').split('\n')
      return { id: opened.acpSessionId, answer, stopReason, opened }
    },
  })
}

for (const [caps, method] of [['load resume close', 'resume'], ['load close', 'load']]) {
  test(`#417 闲置到时限才关闭会话并结束它的进程；下一条消息用 session/${method} 恢复同一会话，上下文还在`, posix, async t => {
    const box = setup(t)
    const adapter = engineAdapter(box, { env: { ENGINE_CAPS: caps } })
    const first = await adapter.turn('a', 'one')
    assert.deepEqual([first.id, first.answer], ['s1', 'turns=1'])
    await adapter.turn('other', 'one', box.dirs.two)
    const pids = ['s1', 's1-mcp'].map(box.pidOf)

    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    t.mock.timers.tick(15 * MINUTE - 1000)
    assert.equal(await adapter.parkSession('a', { idleMs: 15 * MINUTE }), false)
    await adapter.turn('other', 'two', box.dirs.two)
    t.mock.timers.tick(2000)
    assert.equal(await adapter.parkSession('other', { idleMs: 15 * MINUTE }), false, 'used two seconds ago')
    assert.equal(await adapter.parkSession('a', { idleMs: 15 * MINUTE }), true)
    t.mock.timers.reset()
    assert.deepEqual([adapter.isParked('a'), adapter.canPark('a'), adapter.hasSession('a'), adapter.isParked('other')], [true, false, false, false])
    await waitUntil(() => !pids.some(alive), 'the engine process of the closed session and its MCP server to end')
    assert.equal(box.running('s2'), true)
    assert.equal(await adapter.parkSession('a'), false, 'closed once')

    const next = await adapter.turn('a', 'two')
    assert.deepEqual([next.id, next.answer, next.opened.contextLost], ['s1', 'turns=2', undefined])
    assert.ok(adapter.events.some(e => e.type === 'status' && e.message === '引擎会话此前已关闭以释放内存; session restored'))
    assert.deepEqual([adapter.isParked('a'), box.running('s1')], [false, true])
    assert.deepEqual(box.calls(...OPENING), [['new', undefined], ['new', undefined], ['close', 's1'], [method, 's1']])
    assert.deepEqual(box.logged.filter(l => l.level === 'warn'), [])

    // Compacting a quiet topic is not a message, and needs the session just the same.
    assert.equal(await adapter.parkSession('a'), true)
    assert.equal((await adapter.compact('a')).stopReason, 'end_turn')
    assert.deepEqual(box.calls(...OPENING).slice(-2), [['close', 's1'], [method, 's1']])
  })
}

test('#417 会话恢复不了时改开新会话，并说明旧对话已丢；丢弃已关闭的会话会再发一次 close', posix, async t => {
  const box = setup(t)
  const adapter = engineAdapter(box)
  await adapter.turn('a', 'one')
  box.tell('close-fails')
  assert.equal(await adapter.parkSession('a'), true)
  assert.ok(box.logged.some(l => l.level === 'warn' && /did not confirm the close/.test(l.msg)))
  box.untell('close-fails')
  // The engine still has it open: the next message works all the same.
  assert.equal((await adapter.turn('a', 'two')).answer, 'turns=2')

  assert.equal(await adapter.parkSession('a'), true)
  box.tell('forget')
  const next = await adapter.turn('a', 'three')
  assert.deepEqual([next.id, next.answer, next.opened.contextLost], ['s2', 'turns=1', true])
  assert.ok(adapter.events.some(e => /引擎会话此前已关闭以释放内存; previous session could not be restored/.test(e.message)))
  assert.ok(box.logged.some(l => l.level === 'warn' && /s1|session\/(resume|load)/.test(`${l.msg} ${JSON.stringify(l)}`)))

  assert.equal(await adapter.parkSession('a'), true)
  const before = box.frames().length
  await adapter.discardSession('a')
  assert.deepEqual(box.frames().slice(before).filter(f => f.method).map(f => [f.method, f.params.sessionId]), [['session/close', 's2']])
  assert.equal(adapter.isParked('a'), false)
})

test('#417 关闭还在进行时来的消息先等关闭完成，再恢复会话', posix, async t => {
  const box = setup(t)
  const adapter = engineAdapter(box)
  await adapter.turn('a', 'one')
  box.tell('close-hold')
  const parked = adapter.parkSession('a')
  await waitUntil(() => box.calls('session/close').length === 1, 'session/close on the wire')
  const turn = adapter.turn('a', 'two')
  // Opening another session takes the same steps and started later: by now `a` would have been asked for as well.
  await adapter.turn('b', 'one', box.dirs.two)
  assert.deepEqual(box.calls('session/resume', 'session/load'), [])
  box.untell('close-hold')
  assert.equal(await parked, true)
  assert.equal((await turn).answer, 'turns=2')
  assert.equal(box.running('s1'), true)
})

test('#417 回合进行中、命令还在运行或调用方说忙时都不关闭', posix, async t => {
  const box = setup(t)
  const adapter = engineAdapter(box)
  await adapter.createSession({ sessionId: 'a', cwd: box.dirs.one })
  const held = adapter.prompt('a', 'engine:hold')
  await waitUntil(() => readFileSync(join(box.dirs.engine, 's1.json'), 'utf8').includes('engine:'), 'the turn')
  assert.equal(await adapter.parkSession('a'), false, 'a turn is running')
  await adapter.cancel('a')
  assert.equal((await held).stopReason, 'cancelled')

  // The end of a turn counts as use, also when the engine had been silent for longer than the limit.
  const silent = adapter.prompt('a', 'engine:hold')
  await waitUntil(() => box.calls('session/prompt').length === 2, 'the second turn')
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  t.mock.timers.tick(20 * MINUTE)
  await adapter.cancel('a')
  await silent
  assert.equal(await adapter.parkSession('a', { idleMs: 15 * MINUTE }), false, 'its turn ended just now')
  t.mock.timers.reset()
  await adapter.turn('a', 'one') // back to the real clock: its last use lay 20 minutes ahead

  // A prompt that comes in when the session has just been found idle and its processes are being read, and a call that
  // is already under way.
  let during = null
  const looking = adapter.parkSession('a', { busy() { during ??= adapter.prompt('a', 'one'); return false } })
  assert.equal(await looking, false, 'a prompt came in between')
  assert.equal((await during).stopReason, 'end_turn')
  const opening = adapter.createSession({ sessionId: 'a', cwd: box.dirs.one })
  assert.equal(await adapter.parkSession('a'), false, 'a call on the session has not returned')
  await opening

  await adapter.turn('a', 'engine:run=server')
  assert.equal(await adapter.parkSession('a'), false, 'a command is running')
  assert.equal(await adapter.parkSession('a'), false)
  const kept = box.logged.filter(l => /idle session kept open/.test(l.msg))
  assert.deepEqual(kept.map(l => l.msg), [`[acp] idle session kept open: commands still running: ${box.pidOf('server')}`], 'said once')
  process.kill(box.pidOf('server'), 'SIGKILL')
  await waitUntil(() => !box.running('server'), 'the command to end')
  assert.equal(await adapter.parkSession('a', { busy: () => true }), false, 'the caller has a reason')
  assert.equal(await adapter.parkSession('a'), true, 'none is left')
  assert.deepEqual(box.calls('session/close'), [['close', 's1']])
})

test('#417 引擎不应答取消、停止未确认的会话不关闭', posix, async t => {
  const box = setup(t)
  const adapter = engineAdapter(box, { timeouts: { cancelMs: 100 } })
  for (const sessionId of ['deaf', 'b']) await adapter.createSession({ sessionId, cwd: box.dirs.one })
  const deaf = assert.rejects(adapter.prompt('deaf', 'engine:deaf'), /cancel grace expired/)
  // The engine is not restarted while another session is in a turn. That one lasts until the adapter is disposed of.
  adapter.prompt('b', 'engine:hold').catch(() => {})
  await waitUntil(() => box.calls('session/prompt').length === 2, 'both turns')
  await adapter.cancel('deaf')
  assert.equal(await adapter.waitForCancellation('deaf'), 'abandoned')
  await deaf
  assert.deepEqual([await adapter.parkSession('deaf'), adapter.isParked('deaf')], [false, false], 'nobody knows whether its turn has ended')
  assert.deepEqual(box.calls('session/close'), [])
})

test('#417 默认只关 Claude；Hermes 与没有宣告关闭或恢复能力的引擎始终不关', posix, async t => {
  const cases = {
    'codex-acp': { id: 'codex-acp', engine: 'codex' },
    'claude-acp without close': { env: { ENGINE_CAPS: 'load resume' } },
    'claude-acp without a way back': { env: { ENGINE_CAPS: 'close' } },
  }
  for (const [name, options] of Object.entries(cases)) {
    const box = setup(t)
    const adapter = engineAdapter(box, options)
    await adapter.turn('a', 'one')
    assert.deepEqual([adapter.canPark('a'), await adapter.parkSession('a'), box.running('s1')], [false, false, true], name)
    assert.equal((await adapter.turn('a', 'two')).answer, 'turns=2')
    assert.deepEqual(box.calls(...OPENING), [['new', undefined]], name)
  }
  // Not even when it is asked for, and whatever it advertises: its sessions live in a gateway shared with other clients.
  const hermes = createAcpAdapter({
    log: setup(t).log, manifest: { id: 'hermes-acp', launch: { command: process.execPath, args: [ENGINE] }, _meta: { 'infinite-code': { engine: 'hermes', permission: 'allow', mcp: { transport: 'http' } } } },
    sessionCloseEngines: ['hermes', 'hermes-acp'],
  })
  t.after(() => hermes.dispose())
  assert.deepEqual([hermes.canPark, hermes.parkSession, hermes.isParked], [undefined, undefined, undefined])
})

test('#417 配置里点名的引擎也会关闭；所有会话共用一个进程时，只认在本会话目录里运行的命令', posix, async t => {
  for (const name of ['codex-acp', 'codex']) {
    const box = setup(t)
    const adapter = engineAdapter(box, { id: 'codex-acp', engine: 'codex', env: { ENGINE_SHARED: '1' }, sessionCloseEngines: [name] })
    await adapter.turn('a', 'one')
    await adapter.turn('b', `engine:run=server-${name}`, box.dirs.two)
    assert.equal(await adapter.parkSession('b'), false)
    assert.equal(await adapter.parkSession('a'), true, name)
    assert.equal((await adapter.turn('a', 'two')).answer, 'turns=2')
  }
})

test('#417 哪些进程算会话留下的命令：看引擎会话进程之下的；它已换过、共用一个进程或目录读不到时从严', async t => {
  const { root } = tempDir(t, 'ic-k417-')
  const [mine, other] = ['mine', 'other'].map(name => join(root, name))
  mkdirSync(mine)
  const p = (pid, ppid) => ({ pid, ppid, pgid: pid, start: 'x' })
  const [claude, mcp, theirs, theirCommand] = [p(10, 1), p(11, 10), p(20, 1), p(21, 20)]
  const cwds = new Map([[31, mine], [32, other], [33, join(mine, 'src')], [40, mine], [41, mine]])
  const cases = {
    'nothing new': [[claude, mcp, theirs, theirCommand], []],
    'its commands, wherever they run': [[claude, mcp, theirs, theirCommand, p(30, 10), p(32, 30)], [30, 32]],
    'commands of another session': [[claude, mcp, theirs, p(31, 20), p(40, 1), p(41, 40)], []],
    'its engine process is another one now': [[theirs, p(31, 1), p(32, 1), p(33, 1), p(34, 1)], [31, 33, 34]],
    'one process for every session': [[claude, mcp, theirs, p(31, 1), p(32, 1), p(34, 1)], [31, 34], { shared: true }],
    'no list of processes now': [null, null],
    'none before it was opened': [[claude], null, { opened: null }],
    'none before its first prompt': [[claude], null, { prompted: null }],
  }
  for (const [name, [now, expected, { shared = false, ...baselines } = {}]] of Object.entries(cases)) {
    let table = [theirs, theirCommand]
    const client = { descendants: async () => table }
    const commands = createTurnCommands({ harness: 'test', cwdOf: async () => cwds })
    const opened = await commands.baseline(client)
    table = [claude, mcp, theirs, theirCommand]
    const prompted = await commands.baseline(client)
    table = now
    const left = await commands.left({ opened, prompted, ...baselines }, { cwd: mine, shared })
    assert.deepEqual(left && left.map(({ pid }) => pid), expected, name)
  }
})

test('#417 读不到进程表时，跑过回合的会话不关闭，没跑过的可以', posix, async t => {
  const box = setup(t)
  const adapter = engineAdapter(box, { clientFactory: options => Object.assign(createAcpClient(options), { descendants: async () => null }) })
  await adapter.turn('a', 'one')
  await adapter.createSession({ sessionId: 'b', cwd: box.dirs.two })
  assert.deepEqual([await adapter.parkSession('a'), await adapter.parkSession('b')], [false, true])
  assert.ok(box.logged.some(l => l.msg === '[acp] idle session kept open: its processes cannot be read'))
})

test('#417 读进程表期间会话跑完了一整个回合：读到的已经过时，不关闭，刚启动的命令还在', posix, async t => {
  const box = setup(t)
  let gate = null
  const clientFactory = options => {
    const client = createAcpClient(options)
    const read = client.descendants
    return Object.assign(client, {
      async descendants(...args) {
        const [list, held] = [await read(...args), gate]
        gate = null
        await held?.promise
        return list
      },
    })
  }
  const adapter = engineAdapter(box, { clientFactory })
  await adapter.turn('a', 'one')
  const held = gate = Promise.withResolvers()
  const looking = adapter.parkSession('a')
  await waitUntil(() => gate === null, 'the processes to be read')
  await adapter.turn('a', 'engine:run=server')
  held.resolve()
  assert.equal(await looking, false)
  assert.deepEqual([box.running('server'), box.calls('session/close')], [true, []])
})

test('#417 运行时里还有回合的会话算在使用中', async t => {
  const { root, defer } = tempDir(t, 'ic-k417-')
  const turn = Promise.withResolvers()
  const asked = []
  const runtime = createSessionRuntime({
    dataDir: root, log: undefined, emitPluginEvent() {},
    adapter: {
      onUpdate: () => () => {}, async cancel() {}, async close() {},
      createSession: async ({ sessionId }) => ({ sessionId }),
      prompt: () => turn.promise,
      canPark: () => true,
      async parkSession(sessionId, { idleMs, busy }) { asked.push([idleMs, busy()]); return !busy() },
    },
  })
  defer(() => runtime.close())
  const { id } = runtime.createSession({ title: 'x', cwd: root })
  assert.deepEqual([runtime.parkableSessions(), await runtime.parkSession(id)], [[], false], 'not opened yet')
  runtime.run(id, 'one')
  await waitUntil(() => runtime.parkableSessions().includes(id), 'the engine session')
  assert.equal(await runtime.parkSession(id, { idleMs: 5 }), false)
  turn.resolve({ stopReason: 'end_turn' })
  await waitUntil(() => !runtime.isRunning(id), 'the turn to end')
  assert.equal(await runtime.parkSession(id, { busy: () => true }), false)
  assert.equal(await runtime.parkSession(id), true)
  assert.deepEqual(asked, [[5, true], [0, true], [0, false]])
})

test('#417 INFINITE_CODE_ACP_IDLE_CLOSE_MS：默认 15 分钟，0 为关闭本功能，写错按默认', () => {
  assert.equal(DEFAULT_IDLE_CLOSE_MS, 15 * MINUTE)
  assert.deepEqual([undefined, '', ' ', 'off', '-1', '1.5'].map(idleCloseMs), Array(6).fill(DEFAULT_IDLE_CLOSE_MS))
  assert.deepEqual(['0', ' 60000 ', 5].map(idleCloseMs), [0, 60_000, 5])
})

/** A runtime with these sessions open; `asked` are the answers it got from the timer: [session, idleMs, busy]. */
function idleRuntime(...sessions) {
  const open = new Set(sessions)
  const asked = []
  return {
    open, asked,
    parkableSessions: () => [...open],
    async parkSession(sessionId, { idleMs, busy }) {
      asked.push([sessionId, idleMs, busy()])
      return !busy() && !idleMs && open.delete(sessionId)
    },
  }
}

test('#417 计时器不拖住进程，停机后不再动作；0 时一个计时器也不建', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const timers = t.mock.method(globalThis, 'setInterval')
  const rules = { inUse: () => false, isOver: () => true, log: undefined }
  const card = { sessionId: 'build', reviewSessionId: 'review' }

  const off = idleRuntime('build')
  const disabled = createIdleSessions({ runtime: off, timeoutMs: 0, ...rules })
  disabled.cardOver(card)
  await disabled.sweep()
  disabled.stop()
  createIdleSessions({ runtime: {}, timeoutMs: MINUTE, ...rules }).cardOver(card) // a runtime that cannot
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual([timers.mock.callCount(), off.asked], [0, []])

  const runtime = idleRuntime('topic')
  let busyNow
  const { parkSession } = runtime
  runtime.parkSession = (sessionId, options) => { busyNow = options.busy; return parkSession(sessionId, options) }
  const idle = createIdleSessions({ runtime, timeoutMs: 15 * MINUTE, ...rules })
  assert.equal(timers.mock.calls[0].arguments[1], MINUTE)
  t.mock.timers.tick(MINUTE)
  assert.deepEqual(runtime.asked, [['topic', 15 * MINUTE, false]])
  await idle.sweep()
  idle.cardOver(card)
  assert.equal(busyNow(), false)
  idle.stop()
  assert.equal(busyNow(), true, 'a look still under way closes nothing any more')
  runtime.asked.length = 0
  t.mock.timers.tick(10 * MINUTE)
  await idle.sweep()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(runtime.asked, [])

  timers.mock.restore()
  t.mock.timers.reset()
  const real = t.mock.method(globalThis, 'setInterval')
  const live = createIdleSessions({ runtime, timeoutMs: MINUTE, ...rules })
  assert.equal(real.mock.calls[0].result.hasRef(), false)
  live.stop()
  assert.equal(real.mock.calls[0].result._destroyed, true)
})

test('#417 完结的卡：两个会话立即关闭；当时关不掉的每次巡检再试，卡被续跑就不再催', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const runtime = idleRuntime('build', 'review', 'topic')
  let over = true
  let blocked = true
  const park = runtime.parkSession
  runtime.parkSession = async (sessionId, options) => park(sessionId, { ...options, busy: () => options.busy() || (sessionId === 'build' && blocked) })
  const idle = createIdleSessions({ runtime, timeoutMs: 15 * MINUTE, inUse: sessionId => sessionId === 'topic', isOver: sessionId => over && sessionId !== 'topic' })
  t.after(() => idle.stop())
  idle.cardOver({ sessionId: 'build', reviewSessionId: 'review' })
  assert.deepEqual(runtime.asked, [], 'only after the caller has returned')
  await waitUntil(() => runtime.asked.length === 2, 'both sessions')
  assert.deepEqual(runtime.asked.splice(0), [['build', 0, true], ['review', 0, false]])
  assert.deepEqual([...runtime.open], ['build', 'topic'])
  await idle.sweep()
  assert.deepEqual(runtime.asked.splice(0), [['build', 0, true], ['topic', 15 * MINUTE, true]])
  over = false
  await idle.sweep()
  over = true // another end of the card is another call of cardOver
  await idle.sweep()
  assert.deepEqual(runtime.asked.splice(0).filter(([id]) => id === 'build'), [['build', 15 * MINUTE, true], ['build', 15 * MINUTE, true]])
  blocked = false
  idle.cardOver({ sessionId: 'build' })
  await waitUntil(() => !runtime.open.has('build'), 'the build session to close')

  // Closed in another way meanwhile: not remembered for when it is opened again.
  blocked = true
  runtime.open.add('build')
  idle.cardOver({ sessionId: 'build' })
  await waitUntil(() => runtime.asked.at(-1)?.[0] === 'build', 'the look')
  runtime.open.delete('build')
  await idle.sweep()
  runtime.open.add('build')
  await idle.sweep()
  assert.deepEqual(runtime.asked.filter(([id]) => id === 'build').at(-1), ['build', 15 * MINUTE, true])
})

/** The kernel of the merge tests over the engine above. `closing.on` opens the way for it to close sessions. */
async function kernel(t, { acpIdleCloseMs = 15 * MINUTE, ...options } = {}) {
  const box = setup(t)
  const closing = { on: true, asked: [] }
  const env = await mergeKernel(t, {
    autoMerge: false, coreOptions: { acpIdleCloseMs },
    createAdapter() {
      const adapter = engineAdapter(box, options)
      return Object.assign(Object.create(adapter), {
        setModel: undefined, // the agents of the merge tests name a model this engine does not have
        canPark: sessionId => closing.on && adapter.canPark(sessionId),
        async parkSession(sessionId, opts) {
          const done = await adapter.parkSession(sessionId, opts)
          closing.asked.push([sessionId, done])
          return done
        },
      })
    },
  })
  const { runtime } = env
  return Object.assign(env, {
    box, closing,
    parked: async (...sessions) => { for (const id of sessions) await waitUntil(() => runtime.isParked(id), `${id} closed`) },
    told: name => JSON.parse(readFileSync(join(box.dirs.engine, `${name}.json`), 'utf8')),
    /** Send a card on and wait for the end of that turn. */
    async send(todoId, note) {
      await env.o.messageTodo({ todoId, note })
      assert.equal(env.todo(todoId).phase, 'building')
      await env.phase(todoId, 'review')
    },
    says: todoId => env.todo(todoId).timeline.map(e => e.event).join('\n'),
  })
}

test('#417 合入后构建与审查会话一起关闭，合入结果不变；再发消息时重建工作树，在原会话里接着干', { ...posix, timeout: 60_000 }, async t => {
  const env = await kernel(t)
  const card = await env.approved('one')
  const { sessionId, reviewSessionId, worktreePath } = env.todo(card.id)
  assert.ok(sessionId && reviewSessionId && sessionId !== reviewSessionId)
  assert.deepEqual([env.runtime.isParked(sessionId), env.runtime.isParked(reviewSessionId)], [false, false], 'nothing closes before the card is over')
  await env.o.mergeBuild({ todoId: card.id })
  await env.phase(card.id, 'done')
  const merged = env.todo(card.id)
  await env.parked(sessionId, reviewSessionId)
  await waitUntil(() => !env.box.running('s1') && !env.box.running('s2') && !existsSync(worktreePath), 'processes and worktree gone')
  const after = env.todo(card.id)
  assert.ok(merged.mergeCommitSha)
  for (const key of ['phase', 'mergeCommitSha', 'reviewSha', 'review', 'sessionId', 'reviewSessionId']) assert.deepEqual(after[key], merged[key], key)

  await env.send(card.id, '再补一处')
  assert.equal(env.todo(card.id).sessionId, sessionId)
  assert.equal(env.todo(card.id).worktreePath, worktreePath)
  assert.match(env.says(card.id), /原工作树已清理，重建后在原会话中继续（续聊指令）/)
  assert.equal(env.told('s1').length, 2)
  assert.match(env.told('s1')[1], /再补一处/)
  assert.ok(existsSync(join(worktreePath, 'turn-2.txt')))
  assert.deepEqual(env.box.calls('session/resume', 'session/load'), [['resume', 's1']])
})

test('#417 等待审查结论后处理的卡闲置到时限也关闭；排队、构建、审查、合并中的卡不关；恢复不了时时间线写明', { ...posix, timeout: 60_000 }, async t => {
  const env = await kernel(t, { acpIdleCloseMs: 1 }) // every pass finds it unused for long enough
  env.closing.on = false
  const { id, sessionId } = await env.build('one')
  await waitUntil(() => !env.runtime.isRunning(sessionId), 'the turn to end')
  for (const phase of ['queued', 'building', 'reviewing', 'merging']) {
    env.db.updateTodo(id, { phase })
    env.closing.asked.length = 0
    env.closing.on = true
    await waitUntil(() => env.closing.asked.length >= 3, `three passes over a card that is ${phase}`)
    env.closing.on = false
    assert.deepEqual([...new Set(env.closing.asked.map(([, done]) => done))], [false], phase)
  }
  env.db.updateTodo(id, { phase: 'review' })
  env.closing.on = true
  await env.parked(sessionId)
  assert.equal(env.todo(id).phase, 'review')

  await env.send(id, '第二轮')
  assert.deepEqual([env.told('s1').length, env.todo(id).sessionId], [2, sessionId])
  assert.doesNotMatch(env.says(id), /未能恢复/)

  await env.parked(sessionId)
  env.box.tell('forget')
  await env.send(id, '第三轮')
  assert.deepEqual([env.told('s1').length, env.told('s2').length, env.todo(id).sessionId], [2, 1, sessionId])
  assert.match(env.told('s2')[0], /第三轮/)
  assert.match(env.says(id), /引擎会话关闭后未能恢复，已改用新的引擎会话继续；此前的对话不在它的上下文里/)
})

test('#417 已合入的卡收到消息时名额已满：先排队，轮到时重建工作树并在原会话里执行，指令只送达一次', { ...posix, timeout: 60_000 }, async t => {
  const env = await kernel(t)
  const card = await env.approved('one')
  const { sessionId, worktreePath } = env.todo(card.id)
  await env.o.mergeBuild({ todoId: card.id })
  await env.parked(sessionId)
  await waitUntil(() => !existsSync(worktreePath), 'the worktree to go')

  env.db.updateSettings({ maxConcurrentBuilds: 1 })
  const { todo: other } = await env.o.createTodo({ projectId: env.project.id, topicId: card.topicId, title: 'two', spec: 'engine:hold', kind: 'code', agentId: card.agentId })
  await env.o.startBuild({ todoId: other.id })
  await waitUntil(() => env.runtime.isRunning(env.todo(other.id).sessionId), 'the other card to run')
  assert.equal((await env.o.messageTodo({ todoId: card.id, note: '排队的指令' })).queued, true)
  assert.equal(env.runtime.isParked(sessionId), true)
  await env.o.cancelBuild({ todoId: other.id })
  await env.phase(card.id, 'review')
  assert.equal(env.todo(card.id).sessionId, sessionId)
  assert.deepEqual([env.told('s1').length, env.told('s1')[1].split('排队的指令').length - 1], [2, 1])
  assert.equal(env.db.getTodoQueueItem(card.id), null)
  assert.match(env.says(card.id), /原工作树已清理，重建后在原会话中继续/)
  assert.doesNotMatch(env.says(card.id), /取代|未执行/)
})

test('#417 合入列车不受影响：正在测试的卡和排队等合入的卡闲置再久也不关，合完各自关闭', { ...posix, timeout: 60_000 }, async t => {
  const env = await kernel(t, { acpIdleCloseMs: 1 })
  env.closing.on = false
  const cards = [await env.approved('one'), await env.approved('two')].map(({ id }) => env.todo(id))
  const sessions = cards.flatMap(card => [card.sessionId, card.reviewSessionId])
  env.ctl.set('full.hold')
  const merges = [env.o.mergeBuild({ todoId: cards[0].id })]
  await env.ctl.fullStarted(1)
  merges.push(env.o.mergeBuild({ todoId: cards[1].id })) // too late for the test run of the first one
  await waitUntil(() => /^合入队列第 2 位/.test(env.todo(cards[1].id).progress), 'the second card in the line')
  assert.equal(env.todo(cards[1].id).phase, 'review')
  env.closing.on = true
  await waitUntil(() => sessions.every(id => env.closing.asked.filter(([sid]) => sid === id).length >= 2), 'two passes over all of them')
  assert.deepEqual([...new Set(env.closing.asked.map(([, done]) => done))], [false])
  env.ctl.clear('full.hold')
  await Promise.all(merges)
  await env.parked(...sessions)
  for (const { id, reviewSha } of cards) {
    const { phase, mergeCommitSha, review, reviewSha: reviewed } = env.todo(id)
    assert.deepEqual([phase, Boolean(mergeCommitSha), review.verdict, reviewed], ['done', true, 'APPROVED', reviewSha])
  }
})

test('#417 不用合入的卡标记完成或关闭后也立即关闭会话；项目目录换了地方时改开新会话并重发完整任务', { ...posix, timeout: 60_000 }, async t => {
  const timers = t.mock.method(globalThis, 'setInterval')
  const env = await kernel(t, { acpIdleCloseMs: MINUTE - 1 })
  const own = timers.mock.calls.filter(call => call.arguments[1] === MINUTE - 1).map(call => call.result)
  assert.equal(own.length, 1)
  const answered = async title => {
    const { todo } = await env.o.createTodo({ projectId: env.project.id, topicId: env.db.listTopics()[0].id, title, spec: `规格：${title}`, kind: 'content', agentId: 'ag-k331-b' })
    await env.o.startBuild({ todoId: todo.id })
    await env.phase(todo.id, 'review')
    return env.todo(todo.id)
  }
  const [completed, closed] = [await answered('甲'), await answered('乙')]
  await env.o.completeTodo({ todoId: completed.id })
  await env.parked(completed.sessionId)
  assert.equal(env.runtime.isParked(closed.sessionId), false)
  await env.o.closeTodo({ todoId: closed.id })
  await env.parked(closed.sessionId)

  renameSync(env.repo, `${env.repo}-moved`)
  env.db.updateProject(env.project.id, { repoPath: `${env.repo}-moved` })
  await env.send(completed.id, '补一段')
  assert.match(env.says(completed.id), /原会话已不可用，改用新会话执行（续聊指令）/)
  assert.deepEqual(['规格：甲', '补一段'].map(part => env.told('s3')[0].includes(part)), [true, true])

  env.close()
  assert.equal(own[0]._destroyed, true, 'the kernel leaves no timer behind')
})

test('#417 总管话题安静到时限后关闭会话，下一条消息接着原来的对话', { ...posix, timeout: 60_000 }, async t => {
  const env = await kernel(t, { acpIdleCloseMs: 1 })
  const topic = env.db.createTopic({ title: '总管话题', projectId: env.project.id, autopilot: false })
  const ask = async content => {
    await env.o.sendTopicMessage({ topicId: topic.id, content })
    await waitUntil(() => !env.db.getTopic(topic.id).running, 'the answer')
    await env.parked(env.db.getTopic(topic.id).sessionId)
    return env.db.getTopic(topic.id).sessionId
  }
  assert.equal(await ask('第一问'), await ask('第二问'))
  assert.deepEqual(['第一问', '第二问'].map((question, i) => env.told('s1')[i].includes(question)), [true, true])
  assert.deepEqual(env.box.calls(...OPENING), [['new', undefined], ['close', 's1'], ['resume', 's1'], ['close', 's1']])
})
