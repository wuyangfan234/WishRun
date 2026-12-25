// @tier integration @area engine runtime todos
// #414 Stopping a card ends the commands its turn started in the card's own worktree, and nothing else; ending an ACP
// engine by force takes everything below it along. The processes are real: test/fixtures/command-engine.mjs starts them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAcpClient } from '../src/acp/client.mjs'
import { endCommandsWithCard } from '../src/core/card-stop.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createTurnCommands } from '../src/harness/acp/turn-commands.mjs'
import { endProcesses, listDescendants, listProcesses } from '../src/harness/process-tree.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { createRuntimeEventForwarder } from './helpers/runtime-event-forwarder.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const ENGINE = fileURLToPath(new URL('./fixtures/command-engine.mjs', import.meta.url))
const posix = { skip: process.platform === 'win32' && 'the process table is not read on Windows' }
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
// Before a test's own clean-up signals a PID it read from a file: still a process of the fixture?
const ofFixture = pid => {
  try { return /sleep 600|command-engine/.test(execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })) } catch { return false }
}

/** A temp root with directories, the PIDs written there, and the end of every process that is still running. */
function setup(t, ...names) {
  const { root, defer } = tempDir(t, 'ic-k414-')
  const pids = join(root, 'pids')
  const dirs = Object.fromEntries(['pids', ...names].map(name => [name, join(root, name)]))
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  const pidOf = name => Number(readFileSync(join(pids, `${name}.pid`), 'utf8'))
  defer(async () => {
    const left = readdirSync(pids).filter(name => name.endsWith('.pid')).map(name => pidOf(name.slice(0, -4))).filter(ofFixture)
    for (const pid of left) process.kill(pid, 'SIGKILL')
    await waitUntil(() => !left.some(alive), 'no process left behind')
  })
  const logged = []
  const frameLog = join(root, 'frames.jsonl')
  // Cancels sent and updates the engine sent by itself, in order. A frame is logged in the call that handles it, so
  // whatever an update sets off is in here together with it.
  const kinds = { 'session/cancel': 'cancel', 'session/update': 'talk' }
  const wire = () => readFileSync(frameLog, 'utf8').trim().split('\n').map(line => kinds[JSON.parse(line).frame.method]).filter(Boolean)
  const record = (msg, detail) => logged.push({ msg, ...detail })
  return {
    root, defer, dirs, logged, frameLog, wire,
    talked: times => waitUntil(() => wire().filter(f => f === 'talk').length === times, `the engine talks by itself, ${times}`),
    log: { debug: record, info: record, warn: record, error: record },
    /** PIDs of the named processes, once each of them can be signalled as its test needs it. */
    async ready(...wanted) {
      await waitUntil(() => wanted.every(name => existsSync(join(pids, `${name}.pid`))), `running: ${wanted}`)
      return Object.fromEntries(wanted.map(name => [name, pidOf(name)]))
    },
  }
}

function engineAdapter(box, { engine = 'fake', env = {}, timeouts = {}, commandGraceMs = 150 } = {}) {
  const adapter = createAcpAdapter({
    log: box.log, cwd: box.root, commandGraceMs, frameLog: box.frameLog, env: { ENGINE_DIR: box.dirs.pids, ...env },
    manifest: {
      id: 'command-engine', launch: { command: process.execPath, args: [ENGINE] },
      _meta: { 'infinite-code': {
        engine, permission: 'allow', mcp: { transport: 'http', ignoreAdvertisedCapability: true },
        timeouts: { cancelMs: 5000, exitGraceMs: 2000, ...timeouts }, capabilities: { resumeSession: true },
      } },
    },
  })
  box.defer(() => adapter.dispose())
  return adapter
}

/** Prompt a session with commands; resolves once they run. The turn itself goes on until it is stopped. */
async function begin(box, adapter, sessionId, commands) {
  const turn = adapter.prompt(sessionId, JSON.stringify(commands))
  turn.catch(() => {})
  return { turn, pids: await box.ready(...commands.map(c => c.name)) }
}

const states = pids => Object.fromEntries(Object.entries(pids).map(([name, pid]) => [name, alive(pid)]))

test('#414 停止任务：只结束本回合在本卡工作树里起的命令，忽略 SIGTERM 的补 SIGKILL，其他会话与共享进程不受影响', posix, async t => {
  const box = setup(t, 'card-1/src', 'card-10', 'shared')
  const [mine, other, shared] = [join(box.root, 'card-1'), box.dirs['card-10'], box.dirs.shared]
  const adapter = engineAdapter(box)
  await adapter.createSession({ sessionId: 'a', cwd: mine })
  await adapter.createSession({ sessionId: 'b', cwd: other })
  // Not the engine's: the user's own process in the same worktree.
  const users = spawn('sleep', ['600'], { cwd: mine, stdio: 'ignore' })
  box.defer(() => users.kill('SIGKILL'))
  const { turn, pids } = await begin(box, adapter, 'a', [
    { name: 'server' }, { name: 'stubborn', cwd: join(mine, 'src'), stubborn: true }, { name: 'elsewhere', cwd: shared },
  ])
  // Started after the turn of session a began, so a plain difference of process lists would blame that turn for them.
  const second = await begin(box, adapter, 'b', [{ name: 'other-server' }, { name: 'service', cwd: shared, stubborn: true }])
  const resident = await box.ready('session-1', 'session-2')

  await adapter.cancel('a', { reclaim: { worktreePath: mine } })
  assert.equal(await adapter.waitForCancellation('a'), 'replied')
  assert.equal((await turn).stopReason, 'cancelled')
  assert.deepEqual(states(pids), { server: false, stubborn: false, elsewhere: true })
  assert.deepEqual(states({ ...second.pids, ...resident, users: users.pid, engine: adapter.pid }), {
    'other-server': true, service: true, 'session-1': true, 'session-2': true, users: true, engine: true,
  })
  const kept = box.logged.find(l => l.kept)?.kept
  assert.deepEqual(kept?.map(k => k.reason), ['outside-worktree', 'outside-worktree', 'outside-worktree'])
  assert.deepEqual(kept.map(k => k.pid).sort(), [pids.elsewhere, second.pids['other-server'], second.pids.service].sort())
  const ended = box.logged.find(l => 'killed' in l)
  assert.deepEqual([ended.ended, ended.killed], [2, 1])

  // The other session's turn is still its own to stop, by the worktree's symlinked name as well.
  symlinkSync(other, join(box.root, 'link'))
  await adapter.cancel('b', { reclaim: { worktreePath: join(box.root, 'link') } })
  await adapter.waitForCancellation('b')
  assert.deepEqual(states(second.pids), { 'other-server': false, service: true })
})

test('#414 引擎取消时自己放手的命令（父进程已死）仍算本回合的，会被结束', posix, async t => {
  const box = setup(t, 'card')
  const adapter = engineAdapter(box)
  await adapter.createSession({ sessionId: 'a', cwd: box.dirs.card })
  const { pids } = await begin(box, adapter, 'a', [{ name: 'orphaned', wrapped: true, stubborn: true }])
  await adapter.cancel('a', { reclaim: { worktreePath: box.dirs.card } })
  await adapter.waitForCancellation('a')
  assert.deepEqual(states(pids), { orphaned: false })
})

test('#414 纠偏打断不清理；之后真正停止时，上一回合留下的命令不算本回合新起的', posix, async t => {
  const box = setup(t, 'card')
  const adapter = engineAdapter(box)
  await adapter.createSession({ sessionId: 'a', cwd: box.dirs.card })
  const first = await begin(box, adapter, 'a', [{ name: 'dev-server' }])
  await adapter.cancel('a')
  assert.equal(await adapter.waitForCancellation('a'), 'replied')
  assert.equal((await first.turn).stopReason, 'cancelled')
  assert.deepEqual(states(first.pids), { 'dev-server': true })

  const second = await begin(box, adapter, 'a', [{ name: 'build' }])
  await adapter.cancel('a', { reclaim: { worktreePath: box.dirs.card } })
  await adapter.waitForCancellation('a')
  assert.deepEqual(states({ ...first.pids, ...second.pids }), { 'dev-server': true, build: false })
})

test('#414 没有独立工作树的会话停止时只记日志，不结束任何命令', posix, async t => {
  const box = setup(t, 'repo')
  const adapter = engineAdapter(box)
  await adapter.createSession({ sessionId: 'a', cwd: box.dirs.repo })
  const { pids } = await begin(box, adapter, 'a', [{ name: 'job' }])
  await adapter.cancel('a', { reclaim: { worktreePath: '' } })
  await adapter.waitForCancellation('a')
  assert.deepEqual(states(pids), { job: true })
  assert.deepEqual(box.logged.find(l => /no worktree of its own/.test(l.msg))?.pids, [pids.job])
  process.kill(pids.job)
  await box.talked(1)
  assert.deepEqual(box.wire(), ['cancel', 'talk'])
})

test('#414 下一回合等清理结束才开始，它起的命令不会被上一次停止误杀', posix, async t => {
  const box = setup(t, 'card')
  const adapter = engineAdapter(box, { commandGraceMs: 400 })
  await adapter.createSession({ sessionId: 'a', cwd: box.dirs.card })
  const first = await begin(box, adapter, 'a', [{ name: 'stubborn', stubborn: true }])
  await adapter.cancel('a', { reclaim: { worktreePath: box.dirs.card } })
  await adapter.pendingCancellation('a')
  const second = await begin(box, adapter, 'a', [{ name: 'next' }])
  assert.deepEqual(states({ ...first.pids, ...second.pids }), { stubborn: false, next: true })
})

test('#414 命令被清理后引擎自己开的新一轮立即取消；纠偏之后引擎自己的回合不管', posix, async t => {
  const box = setup(t, 'card')
  const adapter = engineAdapter(box)
  await adapter.createSession({ sessionId: 'a', cwd: box.dirs.card })
  const first = await begin(box, adapter, 'a', [{ name: 'dev-server' }])
  await adapter.cancel('a')
  await adapter.waitForCancellation('a')
  process.kill(first.pids['dev-server'])
  await box.talked(1)
  assert.deepEqual(box.wire(), ['cancel', 'talk'])

  await begin(box, adapter, 'a', [{ name: 'build' }])
  await adapter.cancel('a', { reclaim: { worktreePath: box.dirs.card } })
  await adapter.waitForCancellation('a')
  await box.talked(2)
  assert.deepEqual(box.wire().slice(2), ['cancel', 'talk', 'cancel'])

  // The user sent the card on: what its engine does by itself from here is wanted again.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 5000 }) // well past the pause between two such cancels
  const third = await begin(box, adapter, 'a', [{ name: 'watcher' }])
  await adapter.cancel('a')
  await adapter.waitForCancellation('a')
  process.kill(third.pids.watcher)
  await box.talked(3)
  assert.deepEqual(box.wire().slice(5), ['cancel', 'talk'])
})

test('#414 引擎一直不确认停止：结论仍是 abandoned，命令照样结束，另一会话的回合不受影响', posix, async t => {
  const box = setup(t, 'card', 'other')
  const adapter = engineAdapter(box, { env: { ENGINE_DEAF: '1' }, timeouts: { cancelMs: 100 } })
  await adapter.createSession({ sessionId: 'a', cwd: box.dirs.card })
  await adapter.createSession({ sessionId: 'b', cwd: box.dirs.other })
  const { pids } = await begin(box, adapter, 'a', [{ name: 'server' }])
  const other = await begin(box, adapter, 'b', [{ name: 'other-server' }])
  const enginePid = adapter.pid
  await adapter.cancel('a', { reclaim: { worktreePath: box.dirs.card } })
  assert.equal(await adapter.waitForCancellation('a'), 'abandoned')
  assert.ok(adapter.pendingCancellation('a'))
  assert.deepEqual(states({ ...pids, ...other.pids }), { server: false, 'other-server': true })
  assert.equal(adapter.pid, enginePid)
})

test('#414 身份对不上、工作目录或进程表读不到时，一个进程也不结束', posix, async t => {
  const box = setup(t, 'card')
  const child = spawn('sleep', ['600'], { cwd: box.dirs.card, stdio: 'ignore' })
  box.defer(() => child.kill('SIGKILL'))
  const entry = (await listProcesses()).find(p => p.pid === child.pid)
  // The PID was given to another process since: same number, other start time.
  assert.deepEqual(await endProcesses([{ ...entry, start: 'earlier' }], { graceMs: 50 }), { ended: 0, killed: 0, left: [] })
  assert.ok(alive(child.pid))

  let below = []
  const client = { descendants: async () => below }
  const commands = createTurnCommands({ harness: 'fake', log: box.log, graceMs: 50, cwdOf: async () => new Map() })
  const turn = await commands.baseline(client)
  below = [entry]
  await commands.stop(turn, { sessionId: 'a', worktreePath: box.dirs.card, stopped: Promise.resolve() })
  await commands.pending('a')
  assert.ok(alive(child.pid))
  assert.deepEqual(box.logged.find(l => l.kept)?.kept, [{ pid: child.pid, reason: 'cwd-unknown' }])

  below = null
  assert.equal(await commands.baseline(client), null)
  await commands.stop(turn, { sessionId: 'a', worktreePath: box.dirs.card, stopped: Promise.resolve() })
  await commands.pending('a')
  assert.ok(alive(child.pid))
})

for (const [name, trap] of [['包装进程先退出', ''], ['包装进程也忽略 SIGTERM', 'trap "" TERM; ']]) {
  test(`#414 强制结束 ACP 引擎：${name}时，包装、真引擎和孙进程都不残留`, posix, async t => {
    const box = setup(t)
    const script = `${trap}echo $$ > "$ENGINE_DIR/wrapper.pid"; "$0" "$1"; exit`
    const client = createAcpClient({
      command: '/bin/sh', args: ['-c', script, process.execPath, ENGINE], cwd: box.root, log: box.log,
      env: { ENGINE_DIR: box.dirs.pids, ENGINE_STUBBORN: '1', ENGINE_CHILD: 'tool' },
    })
    box.defer(() => client.dispose({ timeoutMs: 100 }))
    await client.start()
    await client.initialize()
    const pids = await box.ready('wrapper', 'engine', 'tool')
    assert.deepEqual((await client.descendants()).map(p => p.pid).sort(), [pids.engine, pids.tool].sort())
    assert.equal(await client.dispose({ timeoutMs: 300 }), true)
    assert.deepEqual(states(pids), { wrapper: false, engine: false, tool: false })
  })
}

for (const [engine, survives] of [['hermes', true], ['fake', false]]) {
  test(`#414 强制结束${survives ? ' Hermes 时保留它拉起的共享网关' : '其他引擎时独立进程组的后代也一起结束'}`, posix, async t => {
    const box = setup(t, 'card')
    const adapter = engineAdapter(box, {
      engine, timeouts: { exitGraceMs: 300 }, env: { ENGINE_STUBBORN: '1', ENGINE_DAEMON: 'gateway', ENGINE_CHILD: 'tool' },
    })
    await adapter.createSession({ sessionId: 'a', cwd: box.dirs.card })
    const pids = await box.ready('engine', 'gateway', 'tool')
    await adapter.dispose()
    assert.deepEqual(states(pids), { engine: false, gateway: survives, tool: false })
  })
}

test('#414 只有本内核建的工作树才交给清理：外部目录、同前缀目录和指向外面的软链都按没有工作树处理', async t => {
  const { root } = tempDir(t, 'ic-k414-')
  const worktrees = join(root, 'data', 'worktrees')
  for (const dir of ['data/worktrees/card', 'data/worktrees-old', 'repo']) mkdirSync(join(root, dir), { recursive: true })
  symlinkSync(join(root, 'repo'), join(worktrees, 'link'))
  const paths = {
    own: join(worktrees, 'card'), outside: join(root, 'repo'), sibling: join(root, 'data', 'worktrees-old'),
    link: join(worktrees, 'link'), climbing: join(worktrees, 'card') + '/../../../repo', itself: worktrees, none: '',
  }
  const marked = []
  const orchestrator = {
    dataDir: join(root, 'data'),
    db: { getTodo: id => ({ worktreePath: paths[id] }) },
    async cancelBuild() {}, async deleteTodoSafely() {}, async dispatchRpc() {},
  }
  endCommandsWithCard({ orchestrator, runtime: { endCard({ todoId, worktreePath }) { marked.push([todoId, worktreePath()]); return () => {} } } })
  for (const todoId of Object.keys(paths)) await orchestrator.cancelBuild({ todoId })
  assert.deepEqual(marked, Object.keys(paths).map(id => [id, id === 'own' ? paths.own : '']))
})

test('#414 用户停止、删除任务卡或移除项目时清理；纠偏打断、没有工作树的卡和总管话题不清理', { ...posix, timeout: 60_000 }, async t => {
  const box = setup(t, 'repo', 'workspace')
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=test@example.com', ...args], { cwd: box.dirs.repo })
  git('init', '-q', '-b', 'main')
  git('commit', '-qm', 'base', '--allow-empty')
  const adapter = engineAdapter(box, { env: { ENGINE_COMMANDS: JSON.stringify([{ name: 'job-#' }]) } })
  const dataDir = join(box.root, 'data')
  const forwarder = createRuntimeEventForwarder(() => core)
  const runtime = createSessionRuntime({ dataDir, adapter, log: box.log, emitPluginEvent: forwarder.emit })
  box.defer(() => runtime.close())
  const core = createCoreEngine({ dataDir, runtime, workspaceDir: box.dirs.workspace, log: box.log })
  box.defer(() => core.dispose())
  await core.startupRecovery
  const { db, orchestrator } = core
  const project = db.createProject({ name: 'demo', repoPath: box.dirs.repo, mode: 'repo' })
  let prompts = 0
  const job = async () => Object.values(await box.ready(`job-${++prompts}`))[0]
  const startCard = async (kind = 'code') => {
    const { id: todoId } = db.createTodo({ projectId: project.id, title: 'card', kind })
    await orchestrator.startBuild({ todoId })
    return { todoId, pid: await job() }
  }

  const steered = await startCard()
  assert.ok(db.getTodo(steered.todoId).worktreePath)
  const { interrupted } = await orchestrator.messageTodo({ todoId: steered.todoId, note: '换个方向', interrupt: true })
  assert.equal(interrupted, true)
  const resumed = await job()
  assert.deepEqual([alive(steered.pid), alive(resumed)], [true, true])
  await core.dispatchRpc('todo-action', { todoId: steered.todoId, action: 'cancel_build' })
  assert.equal(alive(resumed), false)

  const byChief = await startCard()
  assert.equal((await core.tools.get('cancel_build').execute({ todo_id: byChief.todoId, discard: true })).ok, true)
  assert.equal(alive(byChief.pid), false)
  assert.equal(db.getTodo(byChief.todoId).worktreePath, '')

  const deleted = await startCard()
  await core.dispatchRpc('todo-action', { todoId: deleted.todoId, action: 'delete' })
  assert.equal(alive(deleted.pid), false)
  assert.ok(!db.getTodo(deleted.todoId))

  const research = await startCard('research')
  assert.equal(db.getTodo(research.todoId).worktreePath, '')
  await core.dispatchRpc('todo-action', { todoId: research.todoId, action: 'cancel_build' })
  assert.equal(alive(research.pid), true)

  const topic = db.createTopic({ title: '总管话题', projectId: project.id })
  await orchestrator.sendTopicMessage({ topicId: topic.id, content: '看看进度' })
  const topicJob = await job()
  await core.dispatchRpc('stop-topic-run', { topicId: topic.id })
  assert.equal(alive(topicJob), true)
  assert.ok(box.logged.some(l => l.pids?.includes(topicJob)))

  const withProject = await startCard()
  await core.dispatchRpc('delete-project', { id: project.id })
  assert.equal(alive(withProject.pid), false)
  assert.ok(!db.getProject(project.id))
  await forwarder.drain()
})
