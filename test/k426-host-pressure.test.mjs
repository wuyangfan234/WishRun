// @tier unit
// #426 The grading of the host's memory pressure, what a row of readings means, and the earlier close of idle sessions.
// What the kernel does with it is in k426-memory-hold.test.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NO_PRESSURE, createHostPressureGuard, createMemoryHold, hostPressureGuardEnabled, nextPressure, pressureLevel } from '../src/core/host-pressure.mjs'
import { createIdleSessions } from '../src/core/idle-sessions.mjs'

const MINUTE = 60_000
const quiet = { info() {}, warn() {} }

/** A guard over a list of levels, the last of which stays. `clock.now` moves only when the test moves it. */
function guardOver(...levels) {
  return guardWith({}, ...levels)
}

function guardWith(options, ...levels) {
  const seen = { reads: 0, reclaims: 0, warnings: [] }
  const clock = { now: 1_000_000 }
  const guard = createHostPressureGuard({
    read: async () => {
      seen.reads += 1
      const level = levels.length > 1 ? levels.shift() : levels[0]
      if (level instanceof Error) throw level
      return { level }
    },
    onReclaim: () => { seen.reclaims += 1 },
    confirmMs: 0, clock: () => clock.now,
    log: { info() {}, warn: msg => seen.warnings.push(msg) },
    ...options,
  })
  return { guard, seen, clock, next: (...more) => levels.splice(0, levels.length, ...more), look: () => guard.check({ fresh: true }) }
}

test('#426 分级：1 正常、2 警告、4 临界；其余取值、读不到和非 macOS 一律 unknown', () => {
  const grade = raw => pressureLevel(raw, 'darwin')
  assert.deepEqual(['1', '2', '4', '4\n', 4].map(grade), ['normal', 'warn', 'critical', 'critical', 'critical'])
  for (const raw of ['', '0', '3', '5', '8', '-1', '1.0', '4 4', 'critical', 'NaN', null, undefined]) assert.equal(grade(raw), 'unknown', String(raw))
  for (const platform of ['linux', 'win32', 'freebsd']) assert.equal(pressureLevel('4', platform), 'unknown', platform)
})

test('#426 开关默认开，只有 0 关闭', () => {
  for (const value of [undefined, null, '', '1', 'on', '00']) assert.equal(hostPressureGuardEnabled(value), true, String(value))
  for (const value of ['0', ' 0 ', 0]) assert.equal(hostPressureGuardEnabled(value), false, String(value))
})

test('#426 状态机：警告只回收；连续两次临界才暂缓，中间隔了别的读数就重新数；任何非临界读数立即放行', () => {
  const run = levels => {
    let state = NO_PRESSURE
    return levels.map(level => {
      state = nextPressure(state, level)
      return `${state.holding ? 'hold' : 'go'}${state.reclaim ? '+reclaim' : ''}`
    })
  }
  assert.deepEqual(run(['normal', 'unknown', 'normal']), ['go', 'go', 'go'])
  assert.deepEqual(run(['warn', 'warn', 'warn']), ['go+reclaim', 'go+reclaim', 'go+reclaim'])
  assert.deepEqual(run(['critical', 'critical', 'critical']), ['go+reclaim', 'hold+reclaim', 'hold+reclaim'])
  for (const other of ['normal', 'warn', 'unknown']) {
    const between = other === 'warn' ? 'go+reclaim' : 'go'
    assert.deepEqual(run(['critical', other, 'critical']), ['go+reclaim', between, 'go+reclaim'], `critical, ${other}, critical`)
    assert.deepEqual(run(['critical', 'critical', other]).at(-1), between, `two criticals, then ${other}`)
  }
})

test('#426 看到一次临界会马上再读一次：第二次不是临界就放行，仍是临界才暂缓', async () => {
  const spike = guardOver('critical', 'normal')
  assert.equal(await spike.guard.check(), false)
  assert.deepEqual([spike.seen.reads, spike.guard.holding(), spike.seen.warnings], [2, false, []])

  const real = guardOver('critical')
  assert.equal(await real.guard.check(), true)
  assert.deepEqual([real.seen.reads, real.guard.holding(), real.seen.warnings.length], [2, true, 1])
  await real.look()
  assert.deepEqual([real.seen.reads, real.seen.warnings.length], [3, 1], 'one reading is enough to stay, and it is logged once')
})

test('#426 短时间内共用一次读数，同时来问的也只读一次；过期或要求新读数时再读', async () => {
  const { guard, seen, clock, look } = guardOver('normal')
  assert.deepEqual(await Promise.all([guard.check(), guard.check(), look()]), [false, false, false])
  assert.equal(seen.reads, 1)
  clock.now += 2999
  await guard.check()
  assert.equal(seen.reads, 1)
  clock.now += 1
  await guard.check()
  assert.equal(seen.reads, 2)
  await look()
  assert.equal(seen.reads, 3)
  clock.now -= MINUTE
  await guard.check()
  assert.equal(seen.reads, 4, 'a clock that was set back does not make a reading last')
})

test('#426 等第二次读数时停机：立即结束等待，不再读，也不算临界', { timeout: 20_000 }, async () => {
  const stop = new AbortController()
  const { guard, seen } = guardWith({ confirmMs: 30_000, signal: stop.signal }, 'critical')
  const asked = guard.check()
  await new Promise(setImmediate)
  assert.equal(seen.reads, 1)
  stop.abort()
  assert.deepEqual([await asked, seen.reads], [false, 1])
})

test('#426 读数出错或没有结果按 unknown 放行，已经暂缓的也放行', async () => {
  for (const broken of [new Error('sysctl is gone'), undefined]) {
    const { guard, seen, next, look } = guardOver(broken)
    assert.equal(await guard.check(), false)
    assert.equal(seen.reclaims, 0)
    next('critical')
    assert.equal(await look(), true)
    next(broken)
    assert.equal(await look(), false)
  }
})

test('#426 等待者在恢复或取消时继续，没有暂缓时不等', async () => {
  const { guard, next, look } = guardOver('normal')
  await guard.released()
  next('critical')
  await look()
  const order = []
  const cancel = new AbortController()
  const waits = [guard.released().then(() => order.push('memory is back')), guard.released(cancel.signal).then(() => order.push('cancelled'))]
  await look()
  assert.deepEqual(order, [])
  cancel.abort()
  await waits[1]
  assert.deepEqual(order, ['cancelled'])
  await guard.released(cancel.signal)
  next('warn')
  await look()
  await waits[0]
  assert.deepEqual(order, ['cancelled', 'memory is back'])
})

/** createMemoryHold over cards in a plain object, with a guard that holds until `guard.free()`. `options` replace its parts. */
function holdOver(cards, options = {}) {
  const seen = { reviews: [], logged: [] }
  const free = Promise.withResolvers()
  let holding = true
  const guard = {
    holding: () => holding, check: async () => holding, released: () => free.promise,
    free: () => { holding = false; free.resolve() },
  }
  const hold = createMemoryHold({
    guard, canLaunch: true, isStopping: () => false, log: { warn: msg => seen.logged.push(msg) },
    db: {
      getKv: (key, fallback) => fallback, setKv() {}, listTodoQueue: () => [],
      getTodo: id => cards[id], appendTodoTimeline: id => cards[id],
    },
    writeProgress: (id, progress) => { cards[id].progress = progress },
    drainTodoQueue: async () => {}, wakeManagingTopic: async () => {},
    runIndependentReview: async request => { seen.reviews.push(request) },
    ...options,
  })
  return { guard, hold, seen }
}

test('#426 恢复后出队到一半又变临界：即使没有卡写过在等内存，再次恢复时也会重新出队，每次恢复只出队一次', async () => {
  const { guard, next } = guardOver('critical')
  const [started, start] = [Promise.withResolvers(), Promise.withResolvers()]
  let drains = 0
  const { hold } = holdOver({}, {
    guard,
    async drainTodoQueue() { // the start of the first card outlasts the recovery
      drains += 1
      if (drains === 1) { started.resolve(); await start.promise }
    },
  })
  await hold.tick()
  assert.equal(drains, 0)
  next('normal')
  const recovering = hold.tick()
  await started.promise
  next('critical')
  await hold.tick()
  start.resolve()
  await recovering
  await hold.tick()
  assert.equal(drains, 1)
  next('normal')
  for (let i = 0; i < 3; i += 1) {
    await hold.tick()
    assert.equal(drains, 2)
  }
})

test('#426 不启动引擎的内核（--no-engine）经过一次临界后不自行出队；期间有人要求过构建才出队', async () => {
  const { guard, next } = guardOver('critical')
  let drains = 0
  const { hold } = holdOver({ a: { id: 'a', phase: 'queued', progress: '' } }, { guard, canLaunch: false, drainTodoQueue: async () => { drains += 1 } })
  await hold.tick()
  next('normal')
  await hold.tick()
  assert.equal(drains, 0)
  next('critical')
  await hold.tick()
  hold.showBuild('a')
  next('normal')
  await hold.tick()
  assert.equal(drains, 1)
})

test('#426 门禁等到内存就还原原来的进展行，不等下一次轮询', async () => {
  const cards = { a: { id: 'a', phase: 'building', progress: '正在收尾' } }
  const { guard, hold } = holdOver(cards)
  const waiting = hold.beforeGate('a', new AbortController().signal)
  await Promise.resolve()
  assert.equal(cards.a.progress, '等待内存恢复：系统内存紧张，恢复后自动运行测试门禁')
  guard.free()
  await waiting
  assert.equal(cards.a.progress, '正在收尾')
})

test('#426 恢复后按原参数送审；阶段已变或已删除的卡不再送审', async () => {
  const cards = Object.fromEntries(['same', 'moved', 'gone'].map(id => [id, { id, phase: 'review', progress: '' }]))
  const { guard, hold, seen } = holdOver(cards)
  const request = { reviewerAgentId: 'r', caller: 'chief', configId: 'c2', explicitConfig: true, triedConfigIds: ['c1'] }
  for (const card of Object.values(cards)) hold.holdReview(card, request)
  cards.moved.phase = 'done'
  delete cards.gone
  await hold.tick()
  assert.deepEqual(seen.reviews, [])
  guard.free()
  await hold.tick()
  assert.deepEqual(seen.reviews, [{ todoId: 'same', ...request }])
  assert.deepEqual([cards.same.progress, cards.moved.progress, hold.isReviewHeld('moved'), seen.logged], ['', '', false, []])
})

test('#426 只有警告和临界触发回收；回收失败不影响判断', async () => {
  const { guard, seen, next, look } = guardOver('normal')
  for (const [level, reclaims] of [['normal', 0], ['unknown', 0], ['warn', 1], ['critical', 3], ['normal', 3]]) {
    next(level)
    await look()
    assert.equal(seen.reclaims, reclaims, level)
  }
  const failing = createHostPressureGuard({ read: async () => ({ level: 'warn' }), onReclaim: async () => { throw new Error('no') }, confirmMs: 0, log: quiet })
  assert.equal(await failing.check(), false)
  assert.equal(guard.holding(), false)
})

test('#426 回收走 #417 的关闭路径：只把闲置时限缩到一分钟，占用中的会话照样不关，时限 0 仍是从不关闭', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const idle = timeoutMs => {
    const asked = []
    const sessions = createIdleSessions({
      timeoutMs, log: quiet, inUse: id => id === 'building', isOver: () => false,
      runtime: {
        parkableSessions: () => ['idle', 'building'],
        parkSession: async (id, { idleMs, busy }) => { asked.push([id, idleMs, busy()]); return !busy() },
      },
    })
    t.after(() => sessions.stop())
    return { asked, sessions }
  }
  const usual = idle(15 * MINUTE)
  await usual.sessions.sweep()
  assert.deepEqual(usual.asked.splice(0), [['idle', 15 * MINUTE, false], ['building', 15 * MINUTE, true]], 'the usual sweep is what it was')
  await usual.sessions.reclaim()
  assert.deepEqual(usual.asked.splice(0), [['idle', MINUTE, false], ['building', MINUTE, true]])
  await usual.sessions.sweep()
  assert.deepEqual(usual.asked.map(([, idleMs]) => idleMs), [15 * MINUTE, 15 * MINUTE])

  const shorter = idle(20_000)
  await shorter.sessions.reclaim()
  assert.deepEqual(shorter.asked.map(([, idleMs]) => idleMs), [20_000, 20_000])

  const never = idle(0)
  await never.sessions.reclaim()
  assert.deepEqual(never.asked, [])
})

test('#426 回收撞上进行中的清扫时排在它后面，不会被它吞掉', async () => {
  const asked = []
  let finish
  const held = new Promise(resolve => { finish = resolve })
  const sessions = createIdleSessions({
    timeoutMs: 15 * MINUTE, log: quiet, inUse: () => false, isOver: () => false,
    runtime: { parkableSessions: () => ['idle'], parkSession: async (id, { idleMs }) => { asked.push(idleMs); await held; return false } },
  })
  const sweeping = sessions.sweep()
  const reclaiming = sessions.reclaim()
  assert.deepEqual(asked, [15 * MINUTE])
  finish()
  await Promise.all([sweeping, reclaiming])
  assert.deepEqual(asked, [15 * MINUTE, MINUTE])
  sessions.stop()
})
