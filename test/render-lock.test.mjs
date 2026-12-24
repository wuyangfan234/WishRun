// @tier render
// Keep these checks in the npm test glob, using private locks for the probes.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync,
  utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { waitUntil } from './helpers/deterministic.mjs'
import {
  acquireRenderLock, defaultGlobalRenderSlots, renderLockDir, renderLockWaitMs, renderQuota, renderQuotaDir, renderQuotaRoot,
  reserveProbeQuota, resolveGlobalRenderSlots, slotLockDir, sweepRenderLocks, waitFor,
} from './helpers/real-render.mjs'
import { copyWithImports } from './helpers/fake-worktree.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const helper = new URL('./helpers/real-render.mjs', import.meta.url)

test('render-lock 每个启动 Chromium 的用例都须通过 renderTest 注册', () => {
  const dir = new URL('.', import.meta.url)
  for (const file of readdirSync(dir).filter(name => name.endsWith('.test.mjs'))) {
    const source = readFileSync(new URL(file, dir), 'utf8')
    // Check the registration preceding each launch, including mixed test files.
    let registration
    for (const call of source.matchAll(/^\s*(renderTest|test(?:\.\w+)?)\s*\(|\blaunchChromium\s*\(/gm)) {
      if (call[1]) registration = call[1]
      else assert.equal(registration, 'renderTest', `test/${file} 启动 Chromium 的用例必须由 renderTest 注册`)
    }
  }
})

function isolatedLock(t) {
  const root = makeTempRoot('ic-lock-test-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return join(root, 'render.lock')
}

test('render-lock 互斥等待可取消，超时包含持有者，迟到释放不误删继任者', async t => {
  const dir = isolatedLock(t)
  const release = await acquireRenderLock({ dir, slots: 1 })
  const [owner] = readdirSync(dir)
  await assert.rejects(acquireRenderLock({ dir, slots: 1, timeoutMs: 20 }), err => {
    t.diagnostic(err.message)
    // #318: besides the owner, the message names the holder's pid, liveness, slot, hold time and recent steps.
    const [holder] = err.renderLock.holders
    return err.message.includes('20ms') && err.message.includes(owner) && err.message.includes(dir)
      && err.message.includes(`slot0 holder owner=${owner} pid=${process.pid} alive held=`)
      && err.message.includes('worktree=') && err.message.includes('steps: ') && err.message.includes('waiter steps: ')
      && err.renderLock.stage === 'worktree' && holder.pid === process.pid && holder.alive && holder.heldMs >= 0
  })
  await assert.rejects(acquireRenderLock({ dir, slots: 1, signal: AbortSignal.abort() }), { name: 'AbortError' })
  release()
  const next = await acquireRenderLock({ dir, slots: 1 })
  const [successor] = readdirSync(dir)
  release()
  assert.deepEqual(readdirSync(dir), [successor])
  next()
  assert.equal(existsSync(dir), false)
})

test('render-lock 进程退出释放锁，SIGKILL 后按死亡 PID 接管', async t => {
  const dir = isolatedLock(t)
  const run = code => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { acquireRenderLock } from '${helper}'
    await acquireRenderLock({ dir: process.argv[1], slots: 1 })
    ${code}
  `, dir], { timeout: 5000 })
  assert.equal(run('process.exit(17)').status, 17)
  assert.equal(existsSync(dir), false)
  const killed = run("process.kill(process.pid, 'SIGKILL')")
  if (process.platform === 'win32') assert.notEqual(killed.status, 0, 'TerminateProcess exits without a POSIX signal')
  else assert.equal(killed.signal, 'SIGKILL')
  assert.ok(readdirSync(dir)[0].startsWith(killed.pid + '-'))
  const release = await acquireRenderLock({ dir, slots: 1, timeoutMs: 1000 })
  release()
  assert.equal(existsSync(dir), false)
})

test('render-lock 持有者 PID 仍在使用也能接管过期锁', async t => {
  const dir = isolatedLock(t)
  mkdirSync(join(dir, `${process.pid}-${Date.now() - 180_000}-expired`), { recursive: true })
  const release = await acquireRenderLock({ dir, slots: 1, timeoutMs: 1000 })
  release()
  assert.equal(existsSync(dir), false)
})

test('render-lock waitFor 超时报告最后的假值或异常，致命错误立即抛出', async t => {
  for (const [fn, expected] of [
    [() => false, 'last result=false'],
    [() => null, 'last result=null'],
    [() => undefined, 'last result=undefined'],
    [() => { throw new Error('page disappeared') }, 'last error=Error: page disappeared'],
  ]) {
    await assert.rejects(waitFor(fn, 0, 'probe'), err => {
      t.diagnostic(err.message.split('\n')[0])
      return err.message.includes('probe') && err.message.includes(expected)
    })
  }
  const fatal = Object.assign(new Error('fatal'), { fatal: true })
  await assert.rejects(waitFor(() => { throw fatal }, 'fatal'), err => err === fatal)
  assert.equal(await waitFor(() => 'ready', 'page'), 'ready')
})

test('render-lock waitFor 取消后中断求值与轮询，不再调用条件', { timeout: 2000 }, async () => {
  const controller = new AbortController()
  const reason = new Error('render cancelled')
  const pending = waitFor(() => new Promise(() => {}), 'pending evaluation', controller.signal)
  controller.abort(reason)
  await assert.rejects(pending, err => err === reason)
  let calls = 0
  await assert.rejects(waitFor(() => ++calls, 5000, 'already cancelled', controller.signal), err => err === reason)
  assert.equal(calls, 0)

  const polling = new AbortController()
  const waiting = waitFor(() => { ++calls; return false }, 'polling', polling.signal)
  process.nextTick(() => polling.abort(reason))
  await assert.rejects(waiting, err => err === reason)
  assert.equal(calls, 1)
})

test('render-lock IC_RENDER_LOCK_WAIT_MS 覆盖排队上限并拒绝无效值', async t => {
  // #318: the default budget is 90s (was 240s), so a wedged holder fails fast instead of stretching the gate.
  assert.equal(renderLockWaitMs({ env: {} }), 90_000)
  assert.equal(renderLockWaitMs({ env: { IC_RENDER_LOCK_WAIT_MS: '300000' } }), 300_000)
  const dir = isolatedLock(t)
  const original = process.env.IC_RENDER_LOCK_WAIT_MS
  const release = await acquireRenderLock({ dir, slots: 1 })
  try {
    process.env.IC_RENDER_LOCK_WAIT_MS = '15'
    await assert.rejects(acquireRenderLock({ dir, slots: 1 }), /after 15ms waiting for render lock/)
    for (const value of ['0', '-1', '1.5', 'NaN', '2147483647']) {
      process.env.IC_RENDER_LOCK_WAIT_MS = value
      await assert.rejects(acquireRenderLock({ dir, slots: 1 }), /IC_RENDER_LOCK_WAIT_MS/)
    }
  } finally {
    release()
    if (original === undefined) delete process.env.IC_RENDER_LOCK_WAIT_MS
    else process.env.IC_RENDER_LOCK_WAIT_MS = original
  }
})

test('render-lock renderTest 透传 only 和 todo 选项', t => {
  const env = { ...process.env, TMPDIR: isolatedLock(t) }
  mkdirSync(env.TMPDIR)
  if (process.platform === 'win32') env.TEMP = env.TMPDIR
  delete env.NODE_TEST_CONTEXT
  delete env.IC_RENDER_GLOBAL_SLOTS
  // #318: renderTest takes a machine-wide quota token; keep this child's quota inside its private root.
  env.IC_RENDER_GLOBAL_DIR = env.TMPDIR
  const result = spawnSync(process.execPath, ['--test-reporter=tap', '--test-only', '--input-type=module', '-e', `
    import { renderTest } from '${helper}'
    renderTest('selected', { only: true, todo: 'option forwarded' }, async () => {})
    renderTest('unselected', {}, () => { throw new Error('only ignored') })
  `], { env, encoding: 'utf8', timeout: 5000 })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.match(result.stdout, /selected # TODO option forwarded/)
  assert.doesNotMatch(result.stdout, /unselected/)
})

// ---- #143: per-worktree namespaces, FIFO queue, ticket cleanup ----------------------------------------------

// A child that takes a lock (through any copy of the helper) and reports JSON events on stdout.
const CHILD = `
  import { appendFileSync, readdirSync } from 'node:fs'
  const o = JSON.parse(process.argv[1])
  const { acquireRenderLock, renderLockDir, trace } = await import(o.helper)
  const dir = o.dir ?? renderLockDir()
  const say = event => process.stdout.write(JSON.stringify({ pid: process.pid, dir, ...event }) + '\\n')
  // o.defaults takes the lock the way renderTest and the scripts do: default namespace plus the machine-wide quota (#318).
  const pending = acquireRenderLock(o.defaults
    ? { timeoutMs: o.timeoutMs, label: o.name }
    : { dir, timeoutMs: o.timeoutMs, label: o.name, ...(o.slots !== undefined ? { slots: o.slots } : {}) })
  if (o.leave) {
    // The ticket is taken synchronously; leave the queue by exiting or by being killed.
    say({ event: 'queued', tickets: readdirSync(dir + '.queue') })
    setTimeout(() => o.leave === 'kill' ? process.kill(process.pid, 'SIGKILL') : process.exit(3), 100)
    await new Promise(() => {})
  }
  let release
  try { release = await pending } catch (err) { say({ event: 'failed', message: err.message, stage: err.renderLock?.stage }); process.exit(2) }
  if (o.log) appendFileSync(o.log, o.name + '\\n')
  for (const step of o.steps || []) trace(step)
  say({ event: 'acquired', slot: release.slot, slots: release.slots, slotDir: release.slotDir, owner: release.owner, quota: release.quota })
  if (o.holdUntilStdinEnds) { process.stdin.resume(); await new Promise(r => process.stdin.once('end', r)) }
  else await new Promise(r => setTimeout(r, o.hold ?? 0))
  release()
`

function isolatedRoot(t) {
  const root = makeTempRoot('ic-lock-test-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function childEnv(tmp, extra = {}) {
  const env = { ...process.env, TMPDIR: tmp }
  if (process.platform === 'win32') env.TEMP = env.TMP = tmp
  for (const key of ['NODE_TEST_CONTEXT', 'IC_RENDER_LOCK_KEY', 'IC_RENDER_LOCK_WAIT_MS', 'IC_RENDER_SLOTS', 'IC_RENDER_GLOBAL_SLOTS', 'IC_RENDER_TRACE']) delete env[key]
  // #318: the machine-wide quota of these children lives in the private root, never in the real system temp root.
  env.IC_RENDER_GLOBAL_DIR = tmp
  return { ...env, ...extra }
}

function child(t, options, env) {
  const proc = spawn(process.execPath, ['--input-type=module', '-e', CHILD, JSON.stringify(options)], { env, stdio: 'pipe' })
  t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL') })
  const events = []
  let out = ''
  let err = ''
  proc.stdout.on('data', chunk => {
    out += chunk
    for (let i; (i = out.indexOf('\n')) >= 0; out = out.slice(i + 1)) events.push(JSON.parse(out.slice(0, i)))
  })
  proc.stderr.on('data', chunk => { err += chunk })
  const exit = new Promise(resolve => proc.once('exit', (code, signal) => resolve({ code, signal })))
  const event = name => waitFor(() => events.find(e => e.event === name), 15_000, `${options.name} ${name}`)
  return { proc, exit, event, stderr: () => err }
}

const tickets = dir => {
  try { return readdirSync(`${dir}.queue`).sort() } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
}
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid

/** Copy the helper into a fake worktree so its lock namespace derives from that root. */
function fakeWorktree(root, name) {
  return pathToFileURL(join(copyWithImports(join(root, name), 'test/helpers/real-render.mjs'), 'test/helpers/real-render.mjs')).href
}

test('render-lock 默认命名空间取自 worktree 真实路径的哈希，IC_RENDER_LOCK_KEY 可覆盖', () => {
  const repo = realpathSync.native(fileURLToPath(new URL('..', import.meta.url)))
  const identity = process.platform === 'win32' ? repo.toLowerCase() : repo
  const original = process.env.IC_RENDER_LOCK_KEY
  delete process.env.IC_RENDER_LOCK_KEY
  try {
    const dir = renderLockDir()
    assert.equal(dir, renderLockDir({ identity }))
    assert.equal(dirname(dir), tmpdir())
    assert.match(basename(dir), /^infinite-code-render-[^-]+-[0-9a-f]{12}\.lock$/)
    assert.notEqual(renderLockDir({ identity: identity + '-other' }), dir)
    process.env.IC_RENDER_LOCK_KEY = 'shared-gate'
    assert.equal(renderLockDir(), renderLockDir({ identity: 'shared-gate' }))
    assert.notEqual(renderLockDir(), dir)
  } finally {
    if (original === undefined) delete process.env.IC_RENDER_LOCK_KEY
    else process.env.IC_RENDER_LOCK_KEY = original
  }
})

test('render-lock 不同 worktree 可同时持锁，同一 worktree 的其他进程仍被互斥', async t => {
  const root = isolatedRoot(t)
  const tmp = join(root, 'tmp')
  mkdirSync(tmp)
  const env = childEnv(tmp, { IC_RENDER_SLOTS: '1' })
  const a = fakeWorktree(root, 'wt-a')
  const b = fakeWorktree(root, 'wt-b')
  const holder = child(t, { helper: a, name: 'a', holdUntilStdinEnds: true }, env)
  const held = await holder.event('acquired')
  const other = child(t, { helper: b, name: 'b', timeoutMs: 10_000 }, env)
  const parallel = await other.event('acquired')
  assert.notEqual(parallel.dir, held.dir)
  assert.equal(dirname(held.dir), tmp)
  assert.equal(dirname(parallel.dir), tmp)
  assert.equal((await other.exit).code, 0, other.stderr())
  assert.ok(readdirSync(held.dir)[0].startsWith(`${held.pid}-`), 'worktree A still holds its lock')

  const blocked = child(t, { helper: a, name: 'a2', timeoutMs: 300 }, env)
  const failed = await blocked.event('failed')
  t.diagnostic(failed.message)
  assert.equal(failed.dir, held.dir)
  assert.match(failed.message, /after 300ms waiting for render lock/)
  assert.ok(failed.message.includes(`owner pid-timestamp-id=${held.pid}-`))
  // #318: the holder in the other process is named by worktree and test, read from its claim marker.
  assert.ok(failed.message.includes(`slot0 holder owner=${held.owner} pid=${held.pid} alive held=`), failed.message)
  assert.ok(failed.message.includes('worktree=wt-a') && failed.message.includes('test="a"'), failed.message)
  assert.equal((await blocked.exit).code, 2)

  holder.proc.stdin.end()
  assert.equal((await holder.exit).code, 0, holder.stderr())
  assert.deepEqual(readdirSync(tmp), [])
})

test('render-lock 同一命名空间跨进程按到达顺序交接，锁刚空出时的后到者也不能插队', async t => {
  const root = isolatedRoot(t)
  const dir = join(root, 'render.lock')
  const log = join(root, 'order.log')
  const env = childEnv(root, { IC_RENDER_SLOTS: '1' })
  const release = await acquireRenderLock({ dir, slots: 1 })
  const kids = []
  for (const name of ['c1', 'c2', 'c3']) {
    kids.push(child(t, { helper: helper.href, dir, name, log, hold: 20, timeoutMs: 30_000, slots: 1 }, env))
    await waitFor(() => tickets(dir).length === kids.length, 15_000, `${name} queued`)
  }
  release()
  // Same tick: the mutex is free and nobody has polled yet. Only the queue keeps this arrival at the back.
  const late = acquireRenderLock({ dir, slots: 1, timeoutMs: 30_000, signal: t.signal }).then(next => { appendFileSync(log, 'late\n'); return next })
  for (const kid of kids) assert.equal((await kid.exit).code, 0, kid.stderr())
  ;(await late)()
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['c1', 'c2', 'c3', 'late'])
  assert.equal(existsSync(dir), false)
  assert.equal(existsSync(`${dir}.queue`), false)
})

test('render-lock 取消或超时的排队者立即撤票，其余等待者顺序不变', async t => {
  const dir = isolatedLock(t)
  const release = await acquireRenderLock({ dir, slots: 1 })
  const [owner] = readdirSync(dir)
  const got = []
  const enter = (name, options = {}) => {
    const before = tickets(dir).length
    const pending = acquireRenderLock({ dir, slots: 1, timeoutMs: 20_000, signal: t.signal, ...options }).then(next => { got.push(name); return next })
    assert.equal(tickets(dir).length, before + 1, `${name} takes its ticket on entry`)
    return pending
  }
  const cancel = new AbortController()
  const w1 = enter('w1')
  const w2 = enter('w2', { signal: cancel.signal })
  const w3 = enter('w3', { timeoutMs: 300 })
  const w4 = enter('w4')
  const [t1, t2, t3, t4] = tickets(dir)
  cancel.abort()
  await assert.rejects(w2, { name: 'AbortError' })
  assert.deepEqual(tickets(dir), [t1, t3, t4])
  await assert.rejects(w3, err => {
    t.diagnostic(err.message)
    return err.message.includes('after 300ms') && err.message.includes(owner) && err.message.includes(`1 queued ahead: ${t1}`)
      && err.message.includes(`ahead#1 ticket=${t1} pid=${process.pid} alive waiting=`)
      && err.renderLock.queuedAhead.length === 1 && err.renderLock.queuedAhead[0].info?.stage === 'worktree'
  })
  assert.deepEqual(tickets(dir), [t1, t4])
  assert.ok(t2 && t3)
  release()
  const r1 = await w1
  assert.deepEqual(got, ['w1'])
  r1()
  const r4 = await w4
  assert.deepEqual(got, ['w1', 'w4'])
  r4()
  assert.equal(existsSync(dir), false)
  assert.equal(existsSync(`${dir}.queue`), false)
})

test('render-lock 回收死亡或停更的票据，自己的票被清掉的等待者重新排到队尾', async t => {
  const dir = isolatedLock(t)
  const queue = `${dir}.queue`
  mkdirSync(queue)
  const dead = join(queue, `000000000001-${deadPid()}-${Date.now()}-aaaaaa`)
  const frozen = join(queue, `000000000002-${process.pid}-${Date.now()}-bbbbbb`)
  writeFileSync(dead, '')
  writeFileSync(frozen, '')
  const past = new Date(Date.now() - 60_000)
  utimesSync(frozen, past, past)
  const release = await acquireRenderLock({ dir, slots: 1, timeoutMs: 2000 })
  assert.equal(existsSync(dead), false)
  assert.equal(existsSync(frozen), false)

  const got = []
  const w1 = acquireRenderLock({ dir, slots: 1, timeoutMs: 20_000, signal: t.signal }).then(next => { got.push('w1'); return next })
  const [first] = tickets(dir)
  const w2 = acquireRenderLock({ dir, slots: 1, timeoutMs: 20_000, signal: t.signal }).then(next => { got.push('w2'); return next })
  const [, second] = tickets(dir)
  rmSync(join(queue, first))
  await waitFor(() => tickets(dir).length === 2 && tickets(dir)[0] === second, 5000, 'w1 requeued behind w2')
  release()
  const r2 = await w2
  assert.deepEqual(got, ['w2'])
  r2()
  const r1 = await w1
  assert.deepEqual(got, ['w2', 'w1'])
  r1()
  assert.equal(existsSync(dir), false)
  assert.equal(existsSync(queue), false)
})

test('render-lock 排队者持续刷新票据，长时间等待不会被当成停更票据回收', async t => {
  const dir = isolatedLock(t)
  const release = await acquireRenderLock({ dir, slots: 1 })
  const waiting = acquireRenderLock({ dir, slots: 1, timeoutMs: 20_000, signal: t.signal })
  const [ticket] = tickets(dir)
  const issued = Number(ticket.split('-')[2])
  await waitFor(() => statSync(join(`${dir}.queue`, ticket)).mtimeMs - issued >= 900, 5000, 'ticket heartbeat')
  release()
  ;(await waiting)()
  assert.equal(existsSync(`${dir}.queue`), false)
})

test('render-lock 排队进程退出时撤票，被强杀的排队票据由释放者回收', async t => {
  const dir = isolatedLock(t)
  const env = childEnv(dirname(dir), { IC_RENDER_SLOTS: '1' })
  const release = await acquireRenderLock({ dir, slots: 1 })
  const leaver = child(t, { helper: helper.href, dir, name: 'exit', leave: 'exit', slots: 1 }, env)
  assert.equal((await leaver.event('queued')).tickets.length, 1)
  assert.equal((await leaver.exit).code, 3, leaver.stderr())
  assert.deepEqual(tickets(dir), [])
  assert.equal(existsSync(`${dir}.queue`), false)

  const killed = child(t, { helper: helper.href, dir, name: 'kill', leave: 'kill', slots: 1 }, env)
  const queued = await killed.event('queued')
  const status = await killed.exit
  if (process.platform === 'win32') assert.notEqual(status.code, 0)
  else assert.equal(status.signal, 'SIGKILL')
  assert.deepEqual(tickets(dir), queued.tickets, 'a killed waiter cannot remove its own ticket')
  release()
  assert.equal(existsSync(dir), false)
  assert.equal(existsSync(`${dir}.queue`), false)
})

test('render-lock 锁所在目录被删除后，等待者报错退出而不重建目录树', async t => {
  const root = isolatedRoot(t)
  const dir = join(root, 'nested', 'render.lock')
  mkdirSync(dirname(dir))
  const release = await acquireRenderLock({ dir, slots: 1 })
  const waiting = acquireRenderLock({ dir, slots: 1, timeoutMs: 20_000, signal: t.signal })
  assert.equal(tickets(dir).length, 1)
  rmSync(dirname(dir), { recursive: true, force: true })
  release()
  await assert.rejects(waiting, { code: 'ENOENT' })
  assert.equal(existsSync(dirname(dir)), false)
})

test('render-lock 多进程争用、超时之后不残留锁、队列或暂存目录', async t => {
  const root = isolatedRoot(t)
  const dir = join(root, 'render.lock')
  const env = childEnv(root, { IC_RENDER_SLOTS: '1' })
  const kids = Array.from({ length: 6 }, (_, i) =>
    child(t, { helper: helper.href, dir, name: `k${i}`, hold: 10, timeoutMs: i % 3 === 2 ? 1 : 30_000, slots: 1 }, env))
  const exits = await Promise.all(kids.map(kid => kid.exit))
  assert.ok(exits.every(e => e.code === 0 || e.code === 2), JSON.stringify(exits))
  assert.ok(exits.filter(e => e.code === 0).length >= 4, JSON.stringify(exits))
  assert.deepEqual(readdirSync(root), [])
})

test('render-lock 清扫已死的锁命名空间，保留存活持有者、等待者与无关目录', t => {
  const root = isolatedRoot(t)
  const prefix = basename(renderLockDir({ identity: 'sweep', root })).replace(/[0-9a-f]{12}\.lock$/, '')
  const dead = deadPid()
  const now = Date.now()
  const entry = (name, inner, file) => {
    mkdirSync(join(root, name), { recursive: true })
    if (file) writeFileSync(join(root, name, inner), '')
    else if (inner) mkdirSync(join(root, name, inner))
    return name
  }
  entry(`${prefix}aaaaaaaaaaaa.lock`, `${dead}-${now}-x`)
  entry(`${prefix}aaaaaaaaaaaa.lock.slot-1`, `${dead}-${now}-s1`)
  entry(`${prefix}aaaaaaaaaaaa.lock.slot-2`)
  entry(`${prefix}aaaaaaaaaaaa.lock.slot-1-Ab12Cd`, `${dead}-${now}-Ab12Cd`)
  const liveHolder = entry(`${prefix}bbbbbbbbbbbb.lock`, `${process.pid}-${now}-y`)
  const liveSlot1 = entry(`${prefix}bbbbbbbbbbbb.lock.slot-1`, `${process.pid}-${now}-s1`)
  entry(`${prefix}cccccccccccc.lock.queue`, `000000000001-${dead}-${now}-abcdef`, true)
  const liveWaiter = entry(`${prefix}dddddddddddd.lock.queue`, `000000000001-${process.pid}-${now}-abcdef`, true)
  entry(`${prefix}eeeeeeeeeeee.lock-Ab12Cd`, `${dead}-${now}-Ab12Cd`)
  entry(`${prefix}ffffffffffff.lock`)
  const unrelated = [
    entry(`${prefix}aaaaaaaaaaaa.lock.bak`, `${dead}-${now}-z`),
    entry(`${prefix}aaaaaaaaaaaa.lock.slot-0`, `${dead}-${now}-z`),
    entry('infinite-code-render-other.lock', `${dead}-${now}-z`),
  ]
  sweepRenderLocks(root)
  assert.deepEqual(readdirSync(root).sort(), [liveHolder, liveSlot1, liveWaiter, ...unrelated].sort())
  assert.equal(slotLockDir(join(root, 'x.lock'), 0), join(root, 'x.lock'))
  assert.equal(slotLockDir(join(root, 'x.lock'), 2), join(root, 'x.lock.slot-2'))
})

// ---- #318: machine-wide (cross-worktree) Chromium quota, lock-wait diagnostics ---------------------------------

test('render-lock #318 配额默认按核数与内存保守推导，IC_RENDER_GLOBAL_SLOTS 覆盖、off/0 关闭、非法值拒绝', () => {
  const GiB = 2 ** 30
  assert.equal(defaultGlobalRenderSlots({ cpus: 10, memBytes: 24 * GiB }), 4, '10 cores / 24 GiB -> 4')
  assert.equal(defaultGlobalRenderSlots({ cpus: 16, memBytes: 64 * GiB }), 4, 'capped at 4')
  assert.equal(defaultGlobalRenderSlots({ cpus: 4, memBytes: 16 * GiB }), 2, '4-core CI runner -> 2')
  assert.equal(defaultGlobalRenderSlots({ cpus: 10, memBytes: 8 * GiB }), 2, 'memory bound')
  assert.equal(defaultGlobalRenderSlots({ cpus: 2, memBytes: 8 * GiB }), 1)
  assert.equal(defaultGlobalRenderSlots({ cpus: 1, memBytes: 2 * GiB }), 1, 'never below 1')
  for (const cpus of [0, -4, Number.NaN, 1.5]) assert.equal(defaultGlobalRenderSlots({ cpus, memBytes: 64 * GiB }), 1)
  assert.equal(defaultGlobalRenderSlots({ cpus: 10, memBytes: Number.NaN }), 1)

  assert.equal(resolveGlobalRenderSlots({ env: {}, cpus: 10, memBytes: 24 * GiB }), 4)
  assert.equal(resolveGlobalRenderSlots({ env: { IC_RENDER_GLOBAL_SLOTS: '1' } }), 1)
  assert.equal(resolveGlobalRenderSlots({ env: { IC_RENDER_GLOBAL_SLOTS: ' 6 ' } }), 6)
  assert.equal(resolveGlobalRenderSlots({ env: { IC_RENDER_GLOBAL_SLOTS: '16' } }), 16)
  for (const off of ['0', 'off', 'OFF', ' off ']) assert.equal(resolveGlobalRenderSlots({ env: { IC_RENDER_GLOBAL_SLOTS: off } }), 0)
  for (const bad of ['', ' ', '-1', '1.5', '17', 'NaN', 'on', '2px', '+2', '0x2']) {
    assert.throws(() => resolveGlobalRenderSlots({ env: { IC_RENDER_GLOBAL_SLOTS: bad } }), /IC_RENDER_GLOBAL_SLOTS/, JSON.stringify(bad))
  }

  const root = join(tmpdir(), 'k318-quota-root')
  assert.deepEqual(renderQuota({ env: { IC_RENDER_GLOBAL_DIR: root, IC_RENDER_GLOBAL_SLOTS: '3' } }), { dir: renderQuotaDir({ root }), slots: 3 })
  assert.equal(renderQuota({ env: { IC_RENDER_GLOBAL_DIR: root, IC_RENDER_GLOBAL_SLOTS: 'off' } }), false)
  assert.match(basename(renderQuotaDir({ root })), /^infinite-code-render-[^-]+-global\.lock$/)
  assert.equal(renderQuotaRoot({ env: { IC_RENDER_GLOBAL_DIR: root } }), root)
  if (process.platform !== 'win32') {
    for (const platform of ['linux', 'darwin']) assert.equal(renderQuotaRoot({ env: {}, platform }), realpathSync('/tmp'))
  }
})

test('render-lock #318 配额根取机器级临时目录，不随门禁给每次运行设的 TMPDIR 变化', t => {
  const tmp = isolatedRoot(t)
  const env = childEnv(tmp)
  delete env.IC_RENDER_GLOBAL_DIR
  const probe = `import { renderQuotaRoot } from ${JSON.stringify(helper.href)}; process.stdout.write(renderQuotaRoot())`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { env, encoding: 'utf8', timeout: 10_000 })
  assert.equal(r.status, 0, r.stderr)
  const parent = renderQuotaRoot({ env: {} })
  assert.equal(r.stdout, parent, 'a run with its own TMPDIR still meets every other run in the same quota root')
  assert.notEqual(realpathSync(tmp), parent)
})

test('render-lock #318 跨 worktree 配额封顶同时持有数，按到达顺序交接、不饿死、不残留', async t => {
  const root = isolatedRoot(t)
  const tmp = join(root, 'tmp')
  mkdirSync(tmp)
  // Three worktrees x 2 slots want 6 Chromium at once; the machine allows 3.
  const env = childEnv(tmp, { IC_RENDER_SLOTS: '2', IC_RENDER_GLOBAL_SLOTS: '3' })
  const quotaDir = renderQuotaDir({ root: tmp })
  const helpers = { a: fakeWorktree(root, 'wt-a'), b: fakeWorktree(root, 'wt-b'), c: fakeWorktree(root, 'wt-c') }
  const kids = {}
  const start = name => {
    kids[name] = child(t, { helper: helpers[name[0]], name, defaults: true, holdUntilStdinEnds: true, timeoutMs: 30_000 }, env)
    return kids[name]
  }
  const holding = () => readdirSync(tmp).filter(n => n === basename(quotaDir) || n.startsWith(`${basename(quotaDir)}.slot-`)).length
  const firstWave = {}
  for (const name of ['a1', 'b1', 'c1']) firstWave[name] = await start(name).event('acquired')
  assert.deepEqual(Object.values(firstWave).map(e => e.quota.slot).sort(), [0, 1, 2])
  assert.equal(holding(), 3)
  for (const [i, name] of ['a2', 'b2', 'c2'].entries()) {
    start(name)
    await waitUntil(() => tickets(quotaDir).length === i + 1, { timeoutMs: 15_000, label: `${name} queued for a token` })
  }
  // The late arrivals hold their worktree's slot 1 and wait, in arrival order, for a token.
  const queued = tickets(quotaDir)
  assert.deepEqual(queued.map(name => Number(name.split('-')[1])), ['a2', 'b2', 'c2'].map(n => kids[n].proc.pid))
  for (const name of ['a2', 'b2', 'c2']) {
    const owner = readdirSync(`${firstWave[`${name[0]}1`].dir}.slot-1`)[0]
    assert.ok(owner.startsWith(`${kids[name].proc.pid}-`), `${name} holds its worktree slot 1 while queued`)
  }
  const info = JSON.parse(readFileSync(join(`${quotaDir}.queue`, queued[0]), 'utf8'))
  assert.equal(info.worktree, 'wt-a')
  assert.equal(info.test, 'a2')
  assert.equal(info.stage, 'quota')
  assert.equal(holding(), 3, 'never more than 3 tokens held')

  // b1 frees a token: the queue head a2 takes it, not b2 whose own worktree just freed a slot.
  const order = []
  for (const [done, next] of [['b1', 'a2'], ['a1', 'b2'], ['c1', 'c2']]) {
    kids[done].proc.stdin.end()
    assert.equal((await kids[done].exit).code, 0, kids[done].stderr())
    const got = await kids[next].event('acquired')
    order.push(next)
    assert.equal(holding(), 3, `${next} took the freed token; still 3 held`)
    assert.ok(Number.isInteger(got.quota.slot))
    for (const later of ['a2', 'b2', 'c2'].filter(n => !order.includes(n))) {
      assert.equal(kids[later].proc.exitCode, null)
      assert.ok(tickets(quotaDir).some(name => Number(name.split('-')[1]) === kids[later].proc.pid), `${later} still queued`)
    }
  }
  assert.deepEqual(order, ['a2', 'b2', 'c2'])
  for (const name of ['a2', 'b2', 'c2']) {
    kids[name].proc.stdin.end()
    assert.equal((await kids[name].exit).code, 0, kids[name].stderr())
  }
  assert.deepEqual(readdirSync(tmp), [], 'no worktree lock, queue, token or staging dir left')
})

test('render-lock #318 单 worktree 默认并发不变：配额充足时 2 槽并行，IC_RENDER_SLOTS=1 仍严格单槽', async t => {
  const root = isolatedRoot(t)
  const tmp = join(root, 'tmp')
  mkdirSync(tmp)
  const a = fakeWorktree(root, 'wt-a')
  for (const [slotsEnv, expectHeld] of [['2', 2], ['1', 1]]) {
    const env = childEnv(tmp, { IC_RENDER_SLOTS: slotsEnv, IC_RENDER_GLOBAL_SLOTS: '4' })
    const holders = []
    for (let i = 0; i < expectHeld; i++) {
      const kid = child(t, { helper: a, name: `h${slotsEnv}-${i}`, defaults: true, holdUntilStdinEnds: true, timeoutMs: 10_000 }, env)
      holders.push({ kid, held: await kid.event('acquired') })
    }
    assert.deepEqual(holders.map(h => h.held.slot), expectHeld === 2 ? [0, 1] : [0])
    assert.ok(holders.every(h => h.held.quota && h.held.quota.slots === 4))
    const blocked = child(t, { helper: a, name: `x${slotsEnv}`, defaults: true, timeoutMs: 300 }, env)
    const failed = await blocked.event('failed')
    t.diagnostic(failed.message.split('\n')[0])
    assert.equal(failed.stage, 'worktree', 'the worktree semaphore, not the quota, is what blocks')
    if (slotsEnv === '1') assert.ok(failed.message.includes(`owner pid-timestamp-id=${holders[0].held.owner}`))
    else assert.ok(failed.message.includes(`owners(slots=2)=slot0:${holders[0].held.owner}, slot1:${holders[1].held.owner}`))
    assert.equal((await blocked.exit).code, 2)
    for (const { kid } of holders) {
      kid.proc.stdin.end()
      assert.equal((await kid.exit).code, 0, kid.stderr())
    }
    assert.deepEqual(readdirSync(tmp), [])
  }
})

test('render-lock #318 配额有空位时后到者不能插队，超时只撤自己的票', async t => {
  const root = isolatedRoot(t)
  const quota = { dir: renderQuotaDir({ root }), slots: 2 }
  const queue = `${quota.dir}.queue`
  const head = `000000000001-${process.pid}-${Date.now()}-aaaaaa`
  mkdirSync(queue)
  writeFileSync(join(queue, head), '{}')
  const dir = join(root, 'late.lock')
  await assert.rejects(acquireRenderLock({ dir, slots: 1, quota, timeoutMs: 40, signal: t.signal }), err =>
    err.renderLock?.stage === 'quota' && err.renderLock.queuedAhead[0]?.ticket === head)
  assert.deepEqual(tickets(quota.dir), [head])
  assert.equal(existsSync(dir), false)
  rmSync(join(queue, head))
  const release = await acquireRenderLock({ dir, slots: 1, quota, signal: t.signal })
  release()
  assert.deepEqual(readdirSync(root), [])
})

test('render-lock #318 多槽屏障只占一张 FIFO 票，取消时归还已经预留的槽位', async t => {
  const root = isolatedRoot(t)
  const overrides = { IC_RENDER_GLOBAL_DIR: root, IC_RENDER_GLOBAL_SLOTS: '3' }
  const prior = new Map(Object.keys(overrides).map(k => [k, process.env[k]]))
  t.after(() => {
    for (const [k, v] of prior) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
  Object.assign(process.env, overrides)
  const { dir } = renderQuota()
  const first = await reserveProbeQuota(2, { label: 'first', signal: t.signal })
  assert.ok(existsSync(dir) && existsSync(slotLockDir(dir, 1)), 'both slots reserved before starting the probe')
  const cancel = new AbortController()
  const partial = reserveProbeQuota(3, { label: 'partial', signal: cancel.signal })
  const lastSlot = slotLockDir(dir, 2)
  await waitUntil(() => existsSync(lastSlot) && tickets(dir).length === 1, { label: 'partial reservation', signal: t.signal })
  cancel.abort()
  await assert.rejects(partial, { name: 'AbortError' })
  assert.equal(existsSync(lastSlot), false)
  assert.deepEqual(tickets(dir), [])

  const batch = reserveProbeQuota(3, { label: 'batch', signal: t.signal })
  const [head] = tickets(dir)
  const late = reserveProbeQuota(1, { label: 'late', signal: t.signal })
  assert.equal(tickets(dir).length, 2)
  assert.equal(tickets(dir)[0], head)
  first()
  const release = await batch
  assert.ok([0, 1, 2].every(i => existsSync(slotLockDir(dir, i))))
  assert.equal(tickets(dir).length, 1)
  release()
  ;(await late)()
  assert.deepEqual(readdirSync(root), [])

  // #365: a machine that stays full costs the probe a bounded wait, not a failure, and no partial reservation stays.
  const others = await reserveProbeQuota(1, { label: 'others', signal: t.signal })
  const without = await reserveProbeQuota(3, { label: 'crowded out', signal: t.signal, waitMs: 60 })
  assert.deepEqual([0, 1, 2].filter(i => existsSync(slotLockDir(dir, i))), [0])
  assert.deepEqual(tickets(dir), [])
  without()
  assert.equal(existsSync(slotLockDir(dir, 0)), true)
  others()
  assert.deepEqual(readdirSync(root), [])
})

// Stands in for a Chromium: its own process group and a command line with a --user-data-dir. It lives on its stdin, so
// it cannot outlive this test process.
function standInBrowser(t, dir) {
  const proc = spawn(process.execPath, ['-e', 'process.stdin.pipe(process.stdout); process.stdout.write("up")', '--', `--user-data-dir=${dir}`, 'about:blank'], {
    detached: true, stdio: ['pipe', 'pipe', 'ignore'],
  })
  proc.stdin.on('error', () => {})
  t.after(() => { proc.kill('SIGKILL') })
  const says = () => new Promise(resolve => proc.stdout.once('data', data => resolve(String(data))))
  const gone = new Promise(resolve => proc.once('exit', (code, signal) => resolve(signal)))
  return {
    pid: proc.pid,
    up: says(),
    // 'alive', or the signal that ended it. A signal sent before the ping arrives first, so a killed one cannot answer.
    ping: () => { const answer = says(); proc.stdin.write('alive'); return Promise.race([answer, gone]) },
  }
}

function hostMarker(quotaDir, { slot = 0, owner, record }) {
  const dir = `${slotLockDir(quotaDir, slot)}.host`
  const marker = join(dir, `${owner}-${Date.now()}-host${slot}`)
  mkdirSync(marker, { recursive: true })
  writeFileSync(join(marker, 'holder.json'), JSON.stringify(record))
  return dir
}

test('render-lock #365 属主已死的宿主一律让出令牌；只结束命令行里 profile 路径与记录完全一致的浏览器', { skip: process.platform === 'win32', timeout: 30_000 }, async t => {
  const root = isolatedRoot(t)
  const dead = deadPid()
  const profile = join(root, 'chrome-Ab12Cd')
  const cases = {
    orphan: { ran: profile, recorded: profile, owner: dead, browser: 'SIGKILL', kept: false },
    longerPath: { ran: `${profile}-other`, recorded: profile, owner: dead, browser: 'alive', kept: false },
    unrecorded: { ran: profile, recorded: undefined, owner: dead, browser: 'alive', kept: false },
    ownerAlive: { ran: profile, recorded: profile, owner: process.pid, browser: 'alive', kept: true },
  }
  for (const [slot, c] of Object.values(cases).entries()) {
    c.proc = standInBrowser(t, c.ran)
    c.dir = hostMarker(renderQuotaDir({ root }), { slot, owner: c.owner, record: { browserPid: c.proc.pid, userDataDir: c.recorded } })
  }
  await Promise.all(Object.values(cases).map(c => c.proc.up))
  sweepRenderLocks(root)
  for (const [name, c] of Object.entries(cases)) {
    assert.equal(await c.proc.ping(), c.browser, `${name}: browser`)
    assert.equal(existsSync(c.dir), c.kept, `${name}: marker`)
  }
})

test('render-lock #365 属主已死、浏览器还活着的旧格式宿主不挡排队者', { timeout: 30_000 }, async t => {
  const root = isolatedRoot(t)
  const quota = { dir: renderQuotaDir({ root }), slots: 2 }
  const take = () => acquireRenderLock({ dir: join(root, 'render.lock'), slots: 1, quota, timeoutMs: 5_000, signal: t.signal })
  ;(await take())() // the sweep on first use is over: from here on only the waiter itself can deal with a dead host
  const browser = standInBrowser(t, join(root, 'chrome'))
  await browser.up
  // As found on a real machine: a record from before #365 has no userDataDir, its launcher was killed, its browser runs.
  // It used to count as an idle host: it was asked to retire, never answered, and used up the only request per round.
  const legacy = hostMarker(quota.dir, { slot: 0, owner: deadPid(), record: { browserPid: browser.pid, hostKey: 'gone' } })
  const live = hostMarker(quota.dir, { slot: 1, owner: process.pid, record: { browserPid: browser.pid, hostKey: 'other gate' } })

  const release = await take()
  assert.equal(release.quota.slot, 0)
  assert.equal(existsSync(legacy), false, 'the dead host is dropped, not returned')
  const [marker] = readdirSync(live)
  assert.equal(existsSync(join(live, marker, 'retire')), false, 'a live host is not disturbed while a token is free')
  release()
  assert.equal(await browser.ping(), 'alive', 'a pid without a recorded profile path is never signalled')
})

test('render-lock #318 等配额超时报出持有者、令牌、时长、排队与步骤，并退还本 worktree 槽位', async t => {
  const root = isolatedRoot(t)
  const tmp = join(root, 'tmp')
  mkdirSync(tmp)
  const env = childEnv(tmp, { IC_RENDER_SLOTS: '1', IC_RENDER_GLOBAL_SLOTS: '1' })
  const quotaDir = renderQuotaDir({ root: tmp })
  const holder = child(t, {
    helper: fakeWorktree(root, 'wt-a'), name: 'holder-case', defaults: true, holdUntilStdinEnds: true,
    steps: ['wait k318 board ready', 'cdp Page.navigate'],
  }, env)
  const held = await holder.event('acquired')
  const infoFile = join(held.quota.dir, held.quota.owner, 'holder.json')
  await waitUntil(() => JSON.parse(readFileSync(infoFile, 'utf8')).steps.some(s => s.msg === 'cdp Page.navigate'), {
    timeoutMs: 5_000, label: 'published holder steps with tracing disabled', signal: t.signal,
  })
  const queuedKid = child(t, { helper: fakeWorktree(root, 'wt-b'), name: 'queued-case', defaults: true, timeoutMs: 30_000 }, env)
  await waitUntil(() => tickets(quotaDir).length === 1, { timeoutMs: 15_000, label: 'wt-b queued for the token' })
  const [ahead] = tickets(quotaDir)

  const dir = join(root, 'wt-c.lock')
  await assert.rejects(
    acquireRenderLock({ dir, slots: 1, quota: { dir: quotaDir, slots: 1 }, timeoutMs: 400, label: 'waiter-case', signal: t.signal }),
    err => {
      t.diagnostic(err.message)
      const m = err.message
      const checks = {
        head: m.startsWith(`timed out after 400ms waiting for render lock ${quotaDir} (machine-wide quota across worktrees; owners(tokens=1)=token0:${held.quota.owner}; 1 queued ahead: ${ahead})`),
        stage: m.includes('render lock diagnostics: stage=quota tokens=1 waited=') && err.renderLock.stage === 'quota'
          && m.includes('file=render-lock.test.mjs test="waiter-case"'),
        holder: m.includes(`token0 holder owner=${held.quota.owner} pid=${held.pid} alive held=`),
        who: m.includes('worktree=wt-a test="holder-case" worktreeSlot=0'),
        holderSteps: m.includes('wait k318 board ready') && m.includes('cdp Page.navigate'),
        aheadTicket: m.includes(`ahead#1 ticket=${ahead} pid=${queuedKid.proc.pid} alive waiting=`) && m.includes('worktree=wt-b test="queued-case"'),
        holding: m.includes('waiter holds worktree slot0/1 of wt-c.lock for '),
        waiterSteps: /waiter steps: .*lock quota enqueued/.test(m),
        structured: err.renderLock.holders[0].pid === held.pid && err.renderLock.holders[0].info.test === 'holder-case'
          && err.renderLock.queuedAhead[0].pid === queuedKid.proc.pid,
      }
      assert.deepEqual(Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k), [], m)
      return true
    },
  )
  // The waiter gave back its worktree slot and its quota ticket; the queued wt-b ticket is untouched.
  assert.equal(existsSync(dir), false)
  assert.deepEqual(tickets(quotaDir), [ahead])
  holder.proc.stdin.end()
  assert.equal((await holder.exit).code, 0, holder.stderr())
  assert.ok((await queuedKid.event('acquired')).quota)
  assert.equal((await queuedKid.exit).code, 0, queuedKid.stderr())
  assert.deepEqual(readdirSync(tmp), [])
})

test('render-lock #318 等配额期间续期 worktree 槽位，取到令牌时重新计时；槽位被回收、取消都清理干净', async t => {
  const root = isolatedRoot(t)
  const quota = { dir: join(root, 'quota.lock'), slots: 1 }
  const blocker = await acquireRenderLock({ dir: join(root, 'blocker.lock'), slots: 1, quota })
  const dir = join(root, 'waiter.lock')
  const pending = acquireRenderLock({ dir, slots: 1, quota, timeoutMs: 20_000, restampMs: 40, signal: t.signal })
  const seen = new Set()
  await waitUntil(() => {
    for (const owner of existsSync(dir) ? readdirSync(dir) : []) seen.add(owner)
    return seen.size >= 3
  }, { timeoutMs: 10_000, label: 'worktree claim re-stamped while queued for the quota' })
  const pid = [...seen].map(owner => owner.split('-')[0])
  assert.ok(pid.every(p => p === String(process.pid)), 'the same holder re-stamps its own claim')
  const freedAt = Date.now()
  blocker()
  const release = await pending
  assert.deepEqual(readdirSync(dir), [release.owner])
  assert.ok(Number(release.owner.split('-')[1]) >= freedAt, 'the body lifetime starts when the token is taken')
  assert.ok(existsSync(join(dir, release.owner, 'holder.json')))
  release()

  // Separate the final stamp from the heartbeat. Advance only the claim clock, well below the 30s
  // renewal interval, so an incidental heartbeat on the winning poll can't satisfy this assertion.
  const busy = await acquireRenderLock({ dir: join(root, 'blocker.lock'), slots: 1, quota })
  const shortWait = acquireRenderLock({ dir, slots: 1, quota, timeoutMs: 10_000, signal: t.signal })
  await waitUntil(() => tickets(quota.dir).length === 1, { label: 'short quota wait', signal: t.signal })
  const grantTime = Number(readdirSync(dir)[0].split('-')[1]) + 5_000
  const clock = t.mock.method(Date, 'now', () => grantTime)
  try {
    busy()
    const granted = await shortWait
    try { assert.equal(Number(granted.owner.split('-')[1]), grantTime, 'fresh lifetime even before first heartbeat') }
    finally { granted() }
  } finally {
    clock.mock.restore()
  }

  // A peer reclaimed the waiting slot: the waiter fails at once and withdraws its quota ticket.
  const holdAgain = await acquireRenderLock({ dir: join(root, 'blocker.lock'), slots: 1, quota })
  const lost = acquireRenderLock({ dir, slots: 1, quota, timeoutMs: 20_000, restampMs: 40, signal: t.signal })
  await waitUntil(() => existsSync(dir) && tickets(quota.dir).length === 1, { timeoutMs: 10_000, label: 'waiter queued for the token' })
  rmSync(dir, { recursive: true, force: true })
  await assert.rejects(lost, /was reclaimed while queued for the machine-wide quota/)
  assert.deepEqual(tickets(quota.dir), [])

  // Cancelled while queued for the quota: worktree slot and ticket both go.
  const cancel = new AbortController()
  const aborted = acquireRenderLock({ dir, slots: 1, quota, timeoutMs: 20_000, signal: cancel.signal })
  await waitUntil(() => tickets(quota.dir).length === 1, { timeoutMs: 10_000, label: 'cancellable waiter queued' })
  assert.equal(existsSync(dir), true)
  cancel.abort()
  await assert.rejects(aborted, { name: 'AbortError' })
  assert.equal(existsSync(dir), false)
  assert.deepEqual(tickets(quota.dir), [])
  holdAgain()
  assert.deepEqual(readdirSync(root), [])
})

test('render-lock #318 清扫机器级配额的死令牌、死票与暂存目录，保留存活持有者', t => {
  const root = isolatedRoot(t)
  const quota = basename(renderQuotaDir({ root }))
  const dead = deadPid()
  const now = Date.now()
  const mk = (name, inner) => {
    mkdirSync(join(root, name, ...(inner ? [inner] : [])), { recursive: true })
    return name
  }
  mk(quota, `${dead}-${now}-aaaaaa`)
  writeFileSync(join(root, quota, `${dead}-${now}-aaaaaa`, 'holder.json'), '{}')
  mk(`${quota}.slot-2`, `${dead}-${now}-bbbbbb`)
  mk(`${quota}.slot-2.host`, `${dead}-${now}-bbbbbb`)
  mk(`${quota}.slot-3.host-Ab12Cd`, `${dead}-${now}-Ab12Cd`)
  mk(`${quota}.slot-1-Ab12Cd`, `${dead}-${now}-Ab12Cd`)
  mk(`${quota}.queue`)
  writeFileSync(join(root, `${quota}.queue`, `000000000001-${dead}-${now}-abcdef`), '{}')
  const keep = [
    mk(`${quota}.slot-1`, `${process.pid}-${now}-cccccc`), mk(`${quota}.bak`, `${dead}-${now}-dddddd`),
    mk(`${quota}.host`, `${process.pid}-${now - 180_000}-warm`),
  ]
  // #365: also when the recorded browser pid is alive; nobody is left who could release this host.
  mk(`${quota}.slot-1.host`, `${dead}-${now}-orphan`)
  writeFileSync(join(root, `${quota}.slot-1.host`, `${dead}-${now}-orphan`, 'holder.json'), JSON.stringify({ browserPid: process.pid }))
  sweepRenderLocks(root)
  assert.deepEqual(readdirSync(root).sort(), keep.sort())
})
