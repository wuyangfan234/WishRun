// @tier integration @area todos merge
// #426 What a kernel does while its host is short of memory: at `warn` idle engine sessions close earlier, at a confirmed
// `critical` new builds, independent reviews and test gates wait, and all of it goes on by itself afterwards. Real Git,
// SQLite and gates (helpers/merge-kernel.mjs); the engine and the level of the host are the test's own.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readHostPressure } from '../src/core/host-pressure.mjs'
import { createFileGate, waitUntil as waitFor } from './helpers/deterministic.mjs'
import { setup } from './helpers/merge-kernel.mjs'
import { cleanKernelEnv, spawnTestKernel, stopTestKernel } from './helpers/spawn-env.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const MINUTE = 60_000
const waitUntil = (fn, label) => waitFor(fn, { label, timeoutMs: 20_000 }) // as patient as the merge kernel
const posix = { skip: process.platform === 'win32' && 'POSIX processes' }
const BUILD_WAITS = '等待内存恢复：系统内存紧张，恢复后自动开始构建'
const REVIEW_WAITS = '等待内存恢复：系统内存紧张，恢复后自动开始独立审查'
const GATE_WAITS = '等待内存恢复：系统内存紧张，恢复后自动运行测试门禁'

/**
 * A kernel whose host is as short of memory as the test says. `host.say(...levels)` sets the readings to come, the last
 * one stays; `host.is(level)` lets the kernel take it in as its poll timer would. `engine.turns` are the prompts so far;
 * with `engine.hold` a turn waits until turnOf() lets it go on. The engine closes every session it is asked to, unless
 * the kernel calls it busy.
 */
async function kernel(t, { guard = true, ...coreOptions } = {}) {
  const host = {
    levels: ['normal'], reads: 0,
    say(...levels) { host.levels = levels },
    async is(level) { host.say(level); await env.o.tickHostPressure() },
  }
  const engine = { turns: [], hold: false, waiting: new Map(), asked: [], parked: new Set(), breakReview: false }
  let env = null
  const createAdapter = () => {
    const listeners = new Set()
    const cwds = new Map()
    return {
      id: 'fake-k426',
      onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
      async createSession({ sessionId, cwd }) { cwds.set(sessionId, cwd); engine.parked.delete(sessionId); return { sessionId, cwd } },
      async prompt(sessionId, prompt) {
        const cwd = cwds.get(sessionId)
        const todo = env.db.listTodos({}).find(card => card.worktreePath === cwd)
        const reviewing = todo?.phase === 'reviewing'
        engine.turns.push({ sessionId, todoId: todo?.id, kind: reviewing ? 'review' : 'build', prompt: String(prompt) })
        if (engine.hold) await new Promise(resolve => engine.waiting.set(sessionId, resolve))
        if (reviewing && engine.breakReview) throw new Error('预扣费额度失败：余额不足')
        if (todo && !reviewing) writeFileSync(join(cwd, `${todo.title}.txt`), `${engine.turns.length}\n`)
        for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: reviewing ? '核对无误。\nVERDICT: APPROVED' : '已完成' })
        return { stopReason: 'end_turn' }
      },
      async cancel(sessionId) { engine.waiting.get(sessionId)?.(); return { ok: true } },
      canPark: sessionId => !engine.parked.has(sessionId),
      async parkSession(sessionId, { idleMs, busy }) {
        engine.asked.push({ sessionId, idleMs, busy: busy() })
        if (busy()) return false
        engine.parked.add(sessionId)
        return true
      },
      async close() {},
    }
  }
  env = await setup(t, {
    autoMerge: false, createAdapter,
    coreOptions: {
      acpIdleCloseMs: 15 * MINUTE, hostPressureConfirmMs: 0,
      readHostPressure: guard ? async () => {
        host.reads += 1
        return { level: host.levels.length > 1 ? host.levels.shift() : host.levels[0] }
      } : null,
      ...coreOptions,
    },
  })
  return Object.assign(env, {
    host, engine,
    turnsOf: id => engine.turns.filter(turn => turn.todoId === id).map(turn => turn.kind),
    /** Wait for the turn of a card to reach the engine, and let it go on. */
    async turnOf(id, kind) {
      const turn = await waitUntil(() => engine.turns.findLast(each => each.todoId === id && each.kind === kind && engine.waiting.has(each.sessionId)), `the ${kind} turn of ${id}`)
      return () => { engine.waiting.get(turn.sessionId)(); engine.waiting.delete(turn.sessionId) }
    },
    async card(title) {
      return (await env.o.createTodo({ projectId: env.project.id, topicId: env.db.listTopics()[0].id, title, kind: 'code', agentId: 'ag-k331-b' })).todo
    },
    memoryLines: id => env.todo(id).timeline.map(e => e.event).filter(event => event.includes('内存')),
    /** Nothing about waiting counts as a failure. */
    unharmed(id) {
      const { failedCount, quotaFailCount, quotaBlockedAt, lastError } = env.todo(id)
      assert.deepEqual({ failedCount, quotaFailCount, quotaBlockedAt, lastError }, { failedCount: 0, quotaFailCount: 0, quotaBlockedAt: 0, lastError: '' })
    },
    askReview: id => env.o.runIndependentReview({ todoId: id, reviewerAgentId: 'ag-k331-r' }),
    approvedNow: id => waitUntil(() => env.todo(id).review?.verdict === 'APPROVED' && env.todo(id).phase === 'review', `${id} approved`),
  })
}

test('#426 正常和读不到时一切照旧；警告时只多回收闲置会话，正在跑的不受影响，构建、审查、门禁、合入照常', { timeout: 60_000 }, async t => {
  const env = await kernel(t)
  const { engine, host } = env
  for (const level of ['normal', 'unknown', 'warn']) {
    await host.is(level)
    const card = await env.approved(level)
    await env.o.mergeBuild({ todoId: card.id })
    await env.phase(card.id, 'done')
    assert.deepEqual([env.turnsOf(card.id), env.memoryLines(card.id), env.todo(card.id).progress], [['build', 'review'], [], ''], level)
    if (level !== 'warn') assert.deepEqual(engine.asked.filter(({ idleMs }) => idleMs), [], `${level}: no session is asked to close early`)
  }

  await host.is('normal') // nothing closes until the test says so, however slow the machine
  const idle = await env.build('idle')
  engine.hold = true
  const busy = await env.card('busy')
  await env.o.startBuild({ todoId: busy.id })
  const goOn = await env.turnOf(busy.id, 'build')
  engine.asked.length = 0
  await host.is('warn')
  const { sessionId } = env.todo(busy.id)
  const asked = await waitUntil(() => [idle.sessionId, sessionId].map(id => engine.asked.find(each => each.sessionId === id)).every(Boolean) && engine.asked, 'the sweep')
  assert.deepEqual([...new Set(asked.map(({ idleMs }) => idleMs))], [MINUTE])
  assert.deepEqual([idle.sessionId, sessionId].map(id => engine.parked.has(id)), [true, false])
  assert.equal(env.runtime.isRunning(sessionId), true)
  goOn()
  await env.phase(busy.id, 'review')
})

test('#426 只有一次临界不暂缓；连续两次才让新构建留在队列里，不算失败、不刷时间线，恢复后自动开始', { timeout: 60_000 }, async t => {
  const env = await kernel(t)
  const { host } = env
  host.say('critical', 'normal')
  const spike = await env.build('spike')
  assert.deepEqual([spike.phase, env.memoryLines(spike.id)], ['review', []])

  for (const [back, name] of [['normal', 'one'], ['warn', 'two'], ['unknown', 'three']]) {
    await host.is('critical')
    const { id } = await env.card(name)
    const answer = await env.o.startBuild({ todoId: id })
    assert.deepEqual([answer.queued, answer.memoryHeld, answer.todo.progress], [true, true, BUILD_WAITS])
    const waiting = env.todo(id)
    assert.deepEqual([waiting.phase, waiting.progress, env.memoryLines(id)], ['queued', BUILD_WAITS, ['系统内存紧张，暂缓启动，进入构建队列，内存恢复后自动开始']])
    const row = env.db.getTodoQueueItem(id)
    for (let i = 0; i < 3; i += 1) {
      await host.is('critical')
      assert.deepEqual(await env.o.drainTodoQueue(), [])
    }
    assert.deepEqual([env.todo(id), env.db.getTodoQueueItem(id)], [waiting, row], 'waiting longer writes nothing')
    assert.deepEqual(env.turnsOf(id), [])
    env.unharmed(id)

    await host.is(back)
    await env.phase(id, 'review')
    assert.deepEqual([env.turnsOf(id), env.todo(id).progress, env.db.getTodoQueueItem(id)], [['build'], '', null], back)
    env.unharmed(id)
  }
})

test('#426 暂缓期间腾出的名额、续聊指令都不会带出新的构建；恢复后按原顺序开始，指令只送达一次', { timeout: 60_000 }, async t => {
  const env = await kernel(t)
  const { engine, host } = env
  const talked = await env.build('talked')
  env.db.updateSettings({ maxConcurrentBuilds: 1 })
  engine.hold = true
  const [first, second] = [await env.card('first'), await env.card('second')]
  await env.o.startBuild({ todoId: first.id })
  const goOn = await env.turnOf(first.id, 'build')
  assert.equal((await env.o.startBuild({ todoId: second.id })).queued, true)
  assert.equal(env.todo(second.id).progress, '', 'it waits for a slot, not for memory')

  await host.is('critical')
  assert.equal((await env.o.messageTodo({ todoId: talked.id, note: '补一处说明' })).queued, true)
  assert.match(env.memoryLines(talked.id).join('\n'), /系统内存紧张，暂缓启动，已排队：.*内存恢复后自动继续/)
  await env.o.cancelBuild({ todoId: first.id }) // frees the only slot, and drains
  goOn()
  await waitUntil(() => env.todo(second.id).progress === BUILD_WAITS, 'the queued card to say what it waits for now')
  assert.deepEqual([env.turnsOf(second.id), env.turnsOf(talked.id)], [[], ['build']])

  engine.hold = false
  await host.is('normal')
  for (const { id } of [talked, second]) await waitUntil(() => env.todo(id).phase === 'review' && !env.db.getTodoQueueItem(id), `${id} built`)
  assert.deepEqual([env.turnsOf(talked.id), env.turnsOf(second.id)], [['build', 'build'], ['build']])
  assert.equal(engine.turns.filter(turn => turn.prompt.includes('补一处说明')).length, 1)
  assert.deepEqual([env.todo(talked.id).progress, env.todo(second.id).progress], ['', ''])
})

// No turn ends here, so no gate and no settled run drains the queue: only the poll timer can start the second card.
for (const [fate, fails] of [['已开始的那张照常', false], ['正在开始的那张启动失败', true]]) {
  test(`#426 恢复后正在逐张出队时又变临界：${fate}，后面的留在原位并写明在等内存；再次恢复只凭轮询就开始`, { ...posix, timeout: 60_000 }, async t => {
    const env = await kernel(t, { drainOnStartup: true })
    const { ctl, engine, host } = env
    env.db.updateSettings({ maxConcurrentBuilds: 2 })
    engine.hold = true
    await host.is('critical')
    const [first, second] = [await env.card('first'), await env.card('second')]
    for (const { id } of [first, second]) await env.o.startBuild({ todoId: id })
    const row = env.db.getTodoQueueItem(second.id)
    // Git runs this hook while the worktree of the first card is made: its start takes as long as the test wants.
    const checkout = createFileGate(env.repo, 'checkout')
    const hooks = join(env.repo, '.git', 'hooks')
    mkdirSync(hooks, { recursive: true })
    const once = fails ? `[ -f '${env.repo}/failed' ] || { : > '${env.repo}/failed'; exit 1; }` : ''
    writeFileSync(join(hooks, 'post-checkout'), `#!/bin/sh\n${checkout.shWait(once)}\n`, { mode: 0o755 })

    const recovering = host.is('normal')
    await checkout.waitReady()
    await host.is('critical')
    checkout.release()
    await recovering
    const waiting = env.todo(second.id)
    assert.deepEqual([waiting.phase, waiting.progress, env.memoryLines(second.id).length, env.db.getTodoQueueItem(second.id)], ['queued', BUILD_WAITS, 1, row])
    await host.is('critical')
    assert.deepEqual(env.todo(second.id), waiting, 'waiting longer writes nothing')
    const finish = fails ? [] : [await env.turnOf(first.id, 'build')]
    assert.deepEqual([env.todo(first.id).phase === 'building', Boolean(env.todo(first.id).lastError), env.turnsOf(second.id)], [!fails, fails, []])

    await host.is('normal')
    assert.deepEqual([env.todo(second.id).phase, env.todo(second.id).progress, env.db.getTodoQueueItem(second.id)], ['building', '', null])
    finish.push(await env.turnOf(second.id, 'build'))
    assert.deepEqual([env.turnsOf(first.id), env.turnsOf(second.id), ctl.runs()], [fails ? [] : ['build'], ['build'], []], 'the first card has not moved on')
    for (const go of finish) go()
    for (const { id } of fails ? [second] : [first, second]) await env.phase(id, 'review')
  })
}

test('#426 等第二次读数时停机：正要出队和正要启动的都立即作罢，不碰已关闭的数据库', { timeout: 20_000 }, async t => {
  const env = await kernel(t, { hostPressureConfirmMs: 30_000 })
  const { engine, host } = env
  env.db.updateSettings({ maxConcurrentBuilds: 1 })
  engine.hold = true
  const [running, queued, asked] = [await env.card('running'), await env.card('queued'), await env.card('asked')]
  for (const { id } of [running, queued]) await env.o.startBuild({ todoId: id })
  assert.equal(env.todo(queued.id).phase, 'queued')
  host.say('critical')
  const before = host.reads
  const answers = [env.o.tickHostPressure(), env.o.drainTodoQueue(), env.o.startBuild({ todoId: asked.id })]
  await waitUntil(() => host.reads > before, 'the first critical reading')
  env.close()
  assert.deepEqual(await Promise.all(answers), [undefined, [], { cancelled: true }])
  assert.equal(host.reads, before + 1)
})

test('#426 正在跑的构建、审查和门禁在临界时都跑完；之后要新开的门禁等待，取消等待中的门禁不会再跑它', { timeout: 60_000 }, async t => {
  const env = await kernel(t)
  const { ctl, engine, host } = env
  const reviewed = await env.build('reviewed')
  const merged = await env.approved('merged')
  engine.hold = true
  await env.askReview(reviewed.id)
  const finishReview = await env.turnOf(reviewed.id, 'review')
  const [built, stopped] = [await env.card('built'), await env.card('stopped')]
  const finishBuilds = []
  for (const { id } of [built, stopped]) {
    await env.o.startBuild({ todoId: id })
    finishBuilds.push(await env.turnOf(id, 'build'))
  }
  ctl.set('full.hold')
  const merging = env.o.mergeBuild({ todoId: merged.id })
  await ctl.fullStarted(1)
  const gates = ctl.runs().length

  await host.is('critical')
  finishReview()
  await env.approvedNow(reviewed.id)
  ctl.clear('full.hold')
  await merging
  assert.equal(env.todo(merged.id).phase, 'done')

  for (const finish of finishBuilds) finish()
  for (const { id } of [built, stopped]) await waitUntil(() => env.todo(id).progress === GATE_WAITS, 'its new gate to wait')
  assert.equal(ctl.runs().length, gates)
  assert.deepEqual([env.todo(built.id).phase, env.turnsOf(built.id)], ['building', ['build']])
  await env.o.cancelBuild({ todoId: stopped.id })
  await waitUntil(() => env.todo(stopped.id).progress === '', 'the cancelled card to wait no more')
  await host.is('critical')
  assert.equal(ctl.runs().length, gates)

  await host.is('normal')
  await env.phase(built.id, 'review')
  assert.deepEqual([ctl.runs().length, env.todo(built.id).testGate.exitCode, env.todo(built.id).progress], [gates + 1, 0, ''])
  assert.equal(env.todo(stopped.id).phase, 'todo')
  const gatesShown = env.events.filter(({ type, data }) => type === 'core.todo.activity' && data.liveActivity?.activeTool === 'test_gate').map(({ data }) => data.todoId)
  assert.deepEqual([built.id, stopped.id].map(id => gatesShown.includes(id)), [true, false], 'the cancelled gate does not go on, not even up to its command')
  for (const { id } of [built, stopped, reviewed]) env.unharmed(id)
})

test('#426 合入前的全量门禁也等内存，恢复后自动跑完并合入', { timeout: 60_000 }, async t => {
  const env = await kernel(t)
  const { ctl, host } = env
  const card = await env.approved('one')
  await host.is('critical')
  const merging = env.o.mergeBuild({ todoId: card.id })
  await waitUntil(() => env.todo(card.id).progress === GATE_WAITS, 'the merge gate to wait')
  assert.deepEqual([ctl.fullRuns(), env.todo(card.id).phase], [0, 'merging'])
  await host.is('unknown')
  await merging
  assert.deepEqual([ctl.fullRuns(), env.todo(card.id).phase, env.todo(card.id).progress], [1, 'done', ''])
  env.unharmed(card.id)
})

test('#426 临界时不派新的独立审查，卡留在原阶段并写明原因，重复发起只记一次；恢复后自动送审', { timeout: 60_000 }, async t => {
  const env = await kernel(t)
  const { host } = env
  const card = await env.build('one')
  await host.is('critical')
  const answer = await env.askReview(card.id)
  assert.deepEqual([answer.queued, answer.memoryHeld, answer.todo.phase], [true, true, 'review'])
  assert.match(answer.message, /独立审查暂缓启动，内存恢复后自动送审，无需重复发起/)
  await env.askReview(card.id)
  await host.is('critical')
  assert.deepEqual([env.turnsOf(card.id), env.memoryLines(card.id), env.todo(card.id).progress], [['build'], ['系统内存紧张，独立审查暂缓启动，内存恢复后自动送审'], REVIEW_WAITS])
  env.unharmed(card.id)

  await host.is('normal')
  await env.approvedNow(card.id)
  assert.deepEqual([env.turnsOf(card.id), env.todo(card.id).progress], [['build', 'review'], ''])
  await host.is('normal')
  assert.deepEqual(env.turnsOf(card.id), ['build', 'review'], 'started once')

  // What may not be reviewed is refused now, not when memory is back.
  await host.is('critical')
  await assert.rejects(env.askReview((await env.card('two')).id))
})

test('#426 审查中途线路故障、要换备选线路重审时赶上临界：卡退回待处理等内存，恢复后用备选线路重审', { timeout: 60_000 }, async t => {
  const env = await kernel(t)
  const { engine, host } = env
  const modelConfigs = ['first', 'second'].map(id => ({ id, label: id, harness: 'hermes-acp', provider: 'acme', model: id }))
  env.db.saveAgent({ ...env.db.getAgent('ag-k331-r'), modelConfigs, autoFallback: true })
  const card = await env.build('one')
  engine.hold = true
  await env.askReview(card.id)
  const goOn = await env.turnOf(card.id, 'review')
  await host.is('critical')
  engine.breakReview = true
  goOn()
  await waitUntil(() => env.todo(card.id).progress === REVIEW_WAITS, 'the second review to wait')
  assert.deepEqual([env.todo(card.id).phase, env.turnsOf(card.id)], ['review', ['build', 'review']])
  await env.o.tickWatchdog(Date.now() + 24 * 60 * MINUTE)
  assert.equal(env.todo(card.id).phase, 'review', 'no orphan')

  Object.assign(engine, { hold: false, breakReview: false })
  await host.is('normal')
  await env.approvedNow(card.id)
  assert.deepEqual(env.turnsOf(card.id), ['build', 'review', 'review'])
  assert.match(env.todo(card.id).timeline.map(e => e.event).join('\n'), /second/)
})

test('#426 等待送审的卡被发回去改，恢复后不再送审旧的那一次', { timeout: 60_000 }, async t => {
  const env = await kernel(t)
  const { host } = env
  const card = await env.build('one')
  await host.is('critical')
  await env.askReview(card.id)
  await env.o.messageTodo({ todoId: card.id, note: '先别审，再改一处' })
  assert.equal(env.todo(card.id).phase, 'queued')
  await host.is('normal')
  await waitUntil(() => env.todo(card.id).phase === 'review' && env.turnsOf(card.id).length === 2, 'the second build')
  await host.is('normal')
  assert.deepEqual([env.turnsOf(card.id), env.todo(card.id).progress], [['build', 'build'], ''])
})

test('#426 等待送审不会因重启丢失：内存仍紧张就继续等，恢复后送审；用开关关掉重启也会送审', { timeout: 60_000 }, async t => {
  const env = await kernel(t)
  const { host } = env
  for (const [title, restart] of [['one', {}], ['two', { readHostPressure: null }]]) {
    const card = await env.build(title)
    await host.is('critical')
    await env.askReview(card.id)
    await env.restart(restart)
    await env.core.startupRecovery
    assert.equal(env.todo(card.id).progress, '')
    if (title === 'one') {
      await host.is('critical')
      await host.is('critical')
      assert.deepEqual([env.turnsOf(card.id), env.todo(card.id).progress, env.memoryLines(card.id).length], [['build'], REVIEW_WAITS, 1])
    }
    await host.is('normal')
    await env.approvedNow(card.id)
    assert.deepEqual([env.turnsOf(card.id), env.todo(card.id).progress], [['build', 'review'], ''])
  }
})

test('#426 关口重扫不为等内存的审查唤醒总管', { timeout: 60_000 }, async t => {
  const env = await kernel(t, { drainOnStartup: true }) // the autonomy loops run only in a kernel that may launch
  const { host } = env
  const [held, plain] = [await env.build('held'), await env.build('plain')]
  await host.is('critical')
  await env.askReview(held.id)
  env.db.updateTopic(held.topicId, { autopilot: true })
  for (const { id } of env.db.listWakeLog(500)) env.db.updateWakeLog(id, { status: 'settled' })
  await env.o.tickAutonomy(Date.now() + 60 * MINUTE)
  assert.ok(env.triggers(plain.id).includes('gate_resweep'), env.triggers(plain.id).join())
  assert.ok(!env.triggers(held.id).includes('gate_resweep'), env.triggers(held.id).join())
})

test('#426 不传读数（开关关闭）时完全是旧行为：不读内存、不等待、没有提示', { timeout: 60_000 }, async t => {
  const env = await kernel(t, { guard: false })
  const { engine, host } = env
  await host.is('critical')
  await host.is('critical')
  const card = await env.approved('one')
  await env.o.mergeBuild({ todoId: card.id })
  await env.phase(card.id, 'done')
  assert.deepEqual([host.reads, env.turnsOf(card.id), env.memoryLines(card.id)], [0, ['build', 'review'], []])
  assert.deepEqual(engine.asked.filter(({ idleMs }) => idleMs), [])
})

test('#426 读取：输出原样分级；命令失败、不存在、输出异常都是 unknown；非 macOS 不启动进程', posix, async t => {
  const { root } = tempDir(t, 'ic-k426-')
  const read = (script, platform = 'darwin') => readHostPressure({ platform, command: [process.execPath, '-e', script], timeoutMs: 20_000, clock: () => 7 })
  assert.deepEqual(await Promise.all(['1', '2', '4', '3', ''].map(out => read(`console.log(${JSON.stringify(out)})`))), [
    { level: 'normal', raw: '1', sampledAt: 7 }, { level: 'warn', raw: '2', sampledAt: 7 }, { level: 'critical', raw: '4', sampledAt: 7 },
    { level: 'unknown', raw: '3', sampledAt: 7 }, { level: 'unknown', raw: '', sampledAt: 7 },
  ])
  assert.equal((await read('console.log(4); process.exit(1)')).level, 'unknown', 'a failed command says nothing')
  assert.equal((await readHostPressure({ platform: 'darwin', command: [join(root, 'missing')] })).level, 'unknown')
  const started = join(root, 'started')
  assert.deepEqual(await read(`fs.writeFileSync(${JSON.stringify(started)}, ''); console.log(4)`, 'linux'), { level: 'unknown', raw: '', sampledAt: 7 })
  assert.equal(existsSync(started), false)
})

test('#426 读取超时立即按 unknown 返回，并结束那个进程', posix, async t => {
  const { root, defer } = tempDir(t, 'ic-k426-')
  const file = join(root, 'pid')
  let timeOut // the reader's own time limit runs out when the test says so
  const { setTimeout: start } = globalThis
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => (ms === 1000 ? (timeOut = fn) && start(() => {}, 0) : start(fn, ms, ...args)))
  const reading = readHostPressure({ platform: 'darwin', command: [process.execPath, '-e', `process.on('SIGTERM', () => {}); fs.writeFileSync(${JSON.stringify(file)}, String(process.pid)); setInterval(() => {}, 1000)`] })
  const pid = await waitUntil(() => existsSync(file) && Number(readFileSync(file, 'utf8')), 'the reader process')
  const alive = () => { try { return process.kill(pid, 0) } catch { return false } }
  defer(() => { if (alive()) process.kill(pid, 'SIGKILL') })
  timeOut()
  assert.equal((await reading).level, 'unknown')
  await waitUntil(() => !alive(), 'the reader process to end')
})

const mac = { skip: process.platform !== 'darwin' && 'macOS only', timeout: 60_000 }

test('#426 本机真实读数与 sysctl 一致，不需要特权', mac, async () => {
  const raw = () => execFileSync('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { encoding: 'utf8' }).trim()
  const [before, reading, after] = [raw(), await readHostPressure(), raw()]
  assert.ok([before, after].includes(reading.raw), `${before}, ${reading.raw}, ${after}`)
  assert.equal(reading.level, { 1: 'normal', 2: 'warn', 4: 'critical' }[reading.raw])
})

// Only the answer of sysctl is made up, main.mjs and src/** run as they are.
const CRITICAL_HOST = `data:text/javascript,${encodeURIComponent(`
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
const real = childProcess.execFile
const execFile = (file, ...rest) => (file === '/usr/sbin/sysctl' ? void setImmediate(rest.at(-1), null, '4\\n', '') : real(file, ...rest))
childProcess.execFile = Object.defineProperties(execFile, Object.getOwnPropertyDescriptors(real))
syncBuiltinESMExports()
`)}`

test('#426 真实入口 main.mjs：默认开启，INFINITE_CODE_HOST_PRESSURE_GUARD=0 整体关闭', mac, async t => {
  const freePort = () => new Promise((resolve, reject) => {
    const server = createServer().once('error', reject)
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)) })
  })
  const start = async (extra, use) => {
    const { root, defer } = tempDir(t, 'ic-k426-')
    const [port, mcpPort] = [await freePort(), await freePort()]
    const env = cleanKernelEnv({ INFINITE_CODE_HOME: root, HERMES_HOME: join(root, 'hermes'), ...extra })
    const child = spawnTestKernel([
      '--import', CRITICAL_HOST, fileURLToPath(new URL('../main.mjs', import.meta.url)), '--no-engine',
      '--port', String(port), '--mcp-port', String(mcpPort), '--data-dir', join(root, 'data'), '--workspace', join(root, 'ws'),
    ], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { out += chunk })
    const ended = new Promise(resolve => child.once('exit', resolve))
    defer(async () => { stopTestKernel(child); await ended })
    await waitUntil(() => { assert.equal(child.exitCode, null, out); return /listening on http/.test(out) }, 'the kernel')
    const rpc = async (name, input) => (await fetch(`http://127.0.0.1:${port}/api/rpc/${name}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input }),
    })).json()
    return use(rpc)
  }
  const ask = async rpc => {
    const project = (await rpc('add-project', { name: 'k426', defaultBranch: 'main' })).result.project
    const { todo } = (await rpc('create-todo', { projectId: project.id, title: 'one', kind: 'research', spec: 'one' })).result
    await rpc('todo-action', { todoId: todo.id, action: 'start_build' })
    return (await rpc('get-todo-detail', { todoId: todo.id })).result.todo
  }
  const on = cleanKernelEnv().INFINITE_CODE_HOST_PRESSURE_GUARD === undefined ? {} : { INFINITE_CODE_HOST_PRESSURE_GUARD: '' }
  const [held, free] = await Promise.all([start(on, ask), start({ INFINITE_CODE_HOST_PRESSURE_GUARD: '0' }, ask)])
  assert.deepEqual([held.phase, held.progress], ['queued', BUILD_WAITS])
  assert.doesNotMatch(JSON.stringify(free), /内存/)
  assert.notEqual(free.phase, 'queued')
})
