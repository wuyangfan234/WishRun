// @tier integration
// #365: one full test run at a time per repository, built into scripts/run-tests.mjs.
// The fixtures are real Git repositories with a real second worktree; the lock root is private (IC_RENDER_GLOBAL_DIR).
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import {
  FullRunBusyError, acquireFullRunLock, collectDefaultTestFiles, fullRunLockDir, isFullRun, planTestRun,
} from '../scripts/run-tests.mjs'
import { RENDER_MARKER } from '../scripts/test-tiers.mjs'
import { runDeterministicTestGate } from '../src/core/gate-runner.mjs'
import { processGroupAlive } from '../src/shared/temp-registry.mjs'
import { createFileGate, waitUntil } from './helpers/deterministic.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const RUNNER = new URL('../scripts/run-tests.mjs', import.meta.url).href
const DRIVER = `import { runTestSuite } from ${JSON.stringify(RUNNER)}
process.exitCode = await runTestSuite(process.argv.slice(2), { repoRoot: process.argv[1] })`

const tempRoot = (t, prefix) => {
  const root = makeTempRoot(prefix)
  t.after(() => removeTempRoot(root))
  return root
}
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' })
const lines = file => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [])
const write = (root, rel, text) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true })
  writeFileSync(join(root, rel), text)
}

/** The only test of the fixture: log start, wait for `<name>.go`, log end. It gives up by itself when the directory is
 *  gone or after two minutes, in case the test process above it was killed and cleans up nothing. `groups` lists the
 *  `node --test` processes: each runner starts its own as the leader of a process group. */
const HELD_TEST = `import { appendFileSync, existsSync } from 'node:fs'
import { test } from 'node:test'
test('held', async () => {
  const { K365_DIR: dir, K365_NAME: name } = process.env
  const giveUp = Date.now() + 120_000
  appendFileSync(dir + '/groups', process.ppid + '\\n')
  appendFileSync(dir + '/log', name + ' start\\n')
  while (existsSync(dir) && !existsSync(dir + '/' + name + '.go') && Date.now() < giveUp) await new Promise(r => setTimeout(r, 10))
  appendFileSync(dir + '/log', name + ' end\\n')
})
`

function setup(t) {
  const root = makeTempRoot('ic-k365-full-')
  const runs = []
  // Whatever way the test ended: no runner and none of the test processes it started may outlive it.
  t.after(async () => {
    try {
      const groups = lines(join(root, 'groups')).map(Number).filter(processGroupAlive)
      for (const { proc } of runs) if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
      for (const pid of groups) try { process.kill(-pid, 'SIGKILL') } catch {}
      removeTempRoot(root)
      await waitUntil(() => runs.every(r => r.closed) && !groups.some(processGroupAlive), { timeoutMs: 15_000, label: 'every runner and test process gone' })
    } finally { removeTempRoot(root) }
  })
  const repo = join(root, 'repo')
  write(repo, 'test/a.test.mjs', HELD_TEST)
  for (const name of ['b', 'c', 'd']) write(repo, `test/contracts/${name}.test.mjs`, "import { test } from 'node:test'\ntest('ok', () => {})\n")
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'base')
  const worktree = join(root, 'wt')
  git(repo, 'worktree', 'add', '-q', worktree)
  const locks = join(root, 'locks')
  mkdirSync(locks)
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (k === 'NODE_TEST_CONTEXT' || k.startsWith('IC_')) continue
    env[k] = v
  }
  Object.assign(env, { IC_RENDER_GLOBAL_DIR: locks, K365_DIR: root })
  const run = (name, { cwd = repo, args = [], extra = {} } = {}) => {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', DRIVER, cwd, ...args], {
      cwd, env: { ...env, K365_NAME: name, ...extra }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const started = { proc, closed: false }
    runs.push(started)
    let out = ''
    proc.stdout.on('data', chunk => { out += chunk })
    proc.stderr.on('data', chunk => { out += chunk })
    const exit = new Promise(resolve => proc.once('close', (code, signal) => { started.closed = true; resolve({ code, signal }) }))
    // 'close' also waits for whoever inherited the pipes; a killed runner can leave its test processes behind.
    const gone = new Promise(resolve => proc.once('exit', (code, signal) => resolve({ code, signal })))
    return { proc, exit, gone, out: () => out }
  }
  return {
    root, repo, worktree, locks, env, run,
    lockDir: fullRunLockDir(repo, { env }),
    log: () => lines(join(root, 'log')),
    go: name => writeFileSync(join(root, `${name}.go`), ''),
  }
}
const until = (t, fn, label) => waitUntil(fn, { timeoutMs: 30_000, label, signal: t.signal })

test('#365 同仓不同工作树的全量按到达顺序逐个跑，定向测试不排队，跑完不留锁', { timeout: 120_000 }, async t => {
  const env = setup(t)
  assert.equal(fullRunLockDir(env.worktree, { env: env.env }), env.lockDir, 'all worktrees of a repository share one lock')

  const a = env.run('A')
  await until(t, () => env.log().includes('A start'), 'A started')
  const b = env.run('B', { cwd: env.worktree })
  await until(t, () => b.out().includes('排队等待'), 'B queued')
  assert.match(b.out(), new RegExp(`正在跑的是 pid ${a.proc.pid}，前面还有 0 场排队`))
  const c = env.run('C', { args: ['--suite', 'integration'] })
  await until(t, () => c.out().includes('前面还有 1 场排队'), 'C queued behind B')

  // One of four files is a targeted run: it finishes while the full run still holds the lock.
  const targeted = env.run('T', { args: ['test/contracts/b.test.mjs'] })
  assert.equal((await targeted.exit).code, 0, targeted.out())
  assert.doesNotMatch(targeted.out(), /排队/)

  assert.deepEqual(env.log(), ['A start'])
  env.go('A')
  await until(t, () => env.log().includes('B start'), 'B started')
  assert.deepEqual(env.log(), ['A start', 'A end', 'B start'], 'C must not overtake B')
  env.go('B')
  env.go('C')
  for (const run of [a, b, c]) assert.equal((await run.exit).code, 0, run.out())
  assert.deepEqual(env.log(), ['A start', 'A end', 'B start', 'B end', 'C start', 'C end'])
  assert.match(b.out(), /轮到本次全量测试，共等待 \d+ 秒/)
  assert.equal(existsSync(env.lockDir), false)
})

test('#365 持锁的全量被终止或强杀后，排队者接着跑；被终止的排队者不挡路', { timeout: 120_000, skip: process.platform === 'win32' }, async t => {
  const env = setup(t)
  const a = env.run('A')
  await until(t, () => env.log().includes('A start'), 'A started')
  const g = env.run('G')
  await until(t, () => g.out().includes('排队等待'), 'G queued')
  const b = env.run('B', { cwd: env.worktree })
  await until(t, () => b.out().includes('前面还有 1 场排队'), 'B queued behind G')
  g.proc.kill('SIGKILL')
  await g.gone
  a.proc.kill('SIGTERM')
  assert.equal((await a.gone).signal, 'SIGTERM')
  await until(t, () => env.log().includes('B start'), 'B started after SIGTERM')

  const c = env.run('C')
  await until(t, () => c.out().includes('排队等待'), 'C queued')
  b.proc.kill('SIGKILL')
  await b.gone
  await until(t, () => env.log().includes('C start'), 'C started after SIGKILL')
  // SIGKILL cannot take the runner's own test processes along; let that one finish.
  env.go('B')
  env.go('C')
  assert.equal((await c.exit).code, 0, c.out())
  await until(t, () => env.log().includes('B end'), 'orphaned test process finished')
  assert.equal(existsSync(env.lockDir), false)
})

test('#365 等锁超时按失败退出，一个测试也不跑；全量里再起的全量不等自己的父进程', { timeout: 60_000 }, async t => {
  const env = setup(t)
  const release = await acquireFullRunLock({ dir: env.lockDir })
  try {
    const late = env.run('L', { extra: { IC_FULL_TEST_WAIT_MS: '50' } })
    assert.equal((await late.exit).code, 1)
    assert.match(late.out(), new RegExp(`等待同仓的另一场全量测试超过 0 秒，本次没有运行任何测试（持有者 pid ${process.pid}`))
    assert.deepEqual(env.log(), [])

    env.go('N')
    const nested = env.run('N', { extra: { IC_FULL_TEST_RUN: String(process.pid) } })
    assert.equal((await nested.exit).code, 0, nested.out())
    assert.deepEqual(env.log(), ['N start', 'N end'])
  } finally { release() }
  assert.equal(existsSync(env.lockDir), false)
})

test('#365 进程号被别的进程占用时按心跳识别失效的锁和排队票；有心跳的不会被抢', { timeout: 60_000 }, async t => {
  const dir = join(tempRoot(t, 'ic-k365-beat-'), 'lock')
  mkdirSync(dir)
  const old = new Date(Date.now() - 3_600_000)
  // Both files name this live process, but nothing refreshes them.
  const lock = join(dir, 'full-test.lock')
  const ticket = join(dir, `${'1'.padStart(15, '0')}-${process.pid}-deadbeef.wait`)
  for (const [file, text] of [[lock, JSON.stringify({ pid: process.pid, token: 'other' })], [ticket, '']]) {
    writeFileSync(file, text)
    utimesSync(file, old, old)
  }
  let polls = 0
  const release = await acquireFullRunLock({ dir, pollMs: 2, stalledPolls: 5, onWait: () => { polls++ } })
  assert.ok(polls >= 5, `an untouched file is only given up after repeated observation (${polls})`)
  assert.equal(existsSync(ticket), false)

  // The holder's own heartbeat keeps the lock through many more polls than the stall limit.
  await assert.rejects(
    acquireFullRunLock({ dir, pollMs: 20, stalledPolls: 200, timeoutMs: 400 }),
    err => err instanceof FullRunBusyError && err.message.includes(`持有者 pid ${process.pid}`),
  )
  release()
  assert.equal(existsSync(dir), false)
})

test('#365 #367 只有覆盖全部文件或整条集成、渲染轨的运行算全量，再大的子集也不算', t => {
  const env = setup(t)
  const full = (...args) => isFullRun(planTestRun(args, env.repo), env.repo)
  assert.equal(collectDefaultTestFiles(env.repo).length, 4)
  assert.equal(full(), true)
  assert.equal(full('--test-reporter=tap'), true)
  assert.equal(full('--suite', 'integration'), true)
  assert.equal(full('test/a.test.mjs'), false)
  const [a, b, c, d] = collectDefaultTestFiles(env.repo)
  assert.equal(full(a, b, c), false, 'three of four files are still a selection')
  assert.equal(full(a, b, c, c), false, 'the same file twice is one file')
  assert.equal(full(a, b, c, d), true, 'every file, whoever listed them')
  assert.equal(full('test/*.test.mjs'), true, 'a pattern may match everything')
  write(env.repo, 'test/r.test.mjs', `// ${RENDER_MARKER}\n`)
  write(env.repo, 'test/u.test.mjs', '// @tier unit\n')
  assert.equal(full('--suite', 'render'), true, 'a whole track counts even when it is small')
  assert.equal(full('test/r.test.mjs'), false)
  assert.equal(full(a, b, c, d), true, 'the whole integration track')
  assert.equal(full(a, b, c, 'test/r.test.mjs', 'test/u.test.mjs'), false, 'five of six files')
  assert.equal(full('--suite', 'unit'), false, 'the unit track is over in seconds')
})

test('#365 门禁超时不计排队时间，但轮到之后照常计时', { timeout: 60_000 }, async t => {
  const root = tempRoot(t, 'ic-k365-gate-')
  const gate = createFileGate(root, 'queued')
  const script = join(root, 'gate.mjs')
  // Reports 1 more ms of waiting for each ms that passes, exactly like the runner, until released.
  writeFileSync(script, `import { existsSync, writeFileSync } from 'node:fs'
const t0 = performance.now()
writeFileSync(process.env.K365_READY, '')
while (!existsSync(process.env.K365_RELEASE)) {
  writeFileSync(process.env.IC_GATE_QUEUED_FILE, String(Math.round(performance.now() - t0 + 200)))
  await new Promise(r => setTimeout(r, 20))
}
if (process.env.K365_HANG) setInterval(() => {}, 1000)
`)
  const start = extra => runDeterministicTestGate({
    command: `node ${JSON.stringify(script)}`, cwd: root, timeoutMs: 3_000, tempBase: root, signal: t.signal,
    env: { ...process.env, K365_READY: gate.readyPath, K365_RELEASE: gate.releasePath, ...extra },
  })
  const began = performance.now()
  const running = start({})
  await until(t, () => performance.now() - began > 5_000, 'queued for longer than the whole timeout')
  gate.release()
  const passed = await running
  assert.equal(passed.exitCode, 0, passed.summary)
  assert.ok(passed.durationMs > 4_000)

  // Already released: no queueing is reported any more, so the plain timeout applies.
  const hung = await start({ K365_HANG: '1' })
  assert.equal(hung.exitCode, 124)
  assert.equal(hung.timedOut, true)
})
