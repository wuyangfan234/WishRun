// Keep these checks in the npm test glob, using private locks for the probes.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync,
  utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { acquireRenderLock, renderLockDir, slotLockDir, sweepRenderLocks, waitFor } from './helpers/real-render.mjs'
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
    return err.message.includes('20ms') && err.message.includes(owner) && err.message.includes(dir)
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
  const { acquireRenderLock, renderLockDir } = await import(o.helper)
  const dir = o.dir ?? renderLockDir()
  const say = event => process.stdout.write(JSON.stringify({ pid: process.pid, dir, ...event }) + '\\n')
  const pending = acquireRenderLock({ dir, timeoutMs: o.timeoutMs, ...(o.slots !== undefined ? { slots: o.slots } : {}) })
  if (o.leave) {
    // The ticket is taken synchronously; leave the queue by exiting or by being killed.
    say({ event: 'queued', tickets: readdirSync(dir + '.queue') })
    setTimeout(() => o.leave === 'kill' ? process.kill(process.pid, 'SIGKILL') : process.exit(3), 100)
    await new Promise(() => {})
  }
  let release
  try { release = await pending } catch (err) { say({ event: 'failed', message: err.message }); process.exit(2) }
  if (o.log) appendFileSync(o.log, o.name + '\\n')
  say({ event: 'acquired', slot: release.slot, slots: release.slots, slotDir: release.slotDir, owner: release.owner })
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
  for (const key of ['NODE_TEST_CONTEXT', 'IC_RENDER_LOCK_KEY', 'IC_RENDER_LOCK_WAIT_MS', 'IC_RENDER_SLOTS']) delete env[key]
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
  const wt = join(root, name)
  for (const rel of ['test/helpers/real-render.mjs', 'src/harness/cli-process.mjs', 'src/shared/temp-registry.mjs', 'src/shared/safe-remove.mjs', 'src/lock.mjs']) {
    mkdirSync(dirname(join(wt, rel)), { recursive: true })
    copyFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), join(wt, rel))
  }
  return pathToFileURL(join(wt, 'test/helpers/real-render.mjs')).href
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
