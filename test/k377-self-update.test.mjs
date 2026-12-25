// @tier integration @area ops topics
// #377 src/core/self-update.mjs: when an update may run, what it says about itself, and what survives a restart. The
// deployment scripts are a function here, their reports are files written by the test. test/k377-self-update-deploy.test.mjs
// runs the real scripts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { NATIVE_MCP_TOOL_NAMES } from '../src/core/mcp-tools.mjs'
import { SELF_UPDATE_PHASES, createSelfUpdater, launchdRestartArgs, redactLog, releaseLayout } from '../src/core/self-update.mjs'
import { VERSION } from '../src/shared/version.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const [OLD, NEW, TREE, DIGEST] = [['a', 40], ['b', 40], ['c', 40], ['d', 64]].map(([c, n]) => c.repeat(n))
const PORT = 47999
// Put together here, so that no scanner takes this file for a leak.
const SECRETS = {
  github: 'ghp' + '_' + 'Zx9'.repeat(12), openai: 'sk' + '-' + 'Qw7'.repeat(12), bearer: 'Kj4'.repeat(12), cookie: 'Vb2'.repeat(10),
  named: 'Mn5'.repeat(8), url: 'Rt8'.repeat(6), header: 'Pl3'.repeat(9),
}
const leakyLog = [
  'Error: listen EADDRINUSE 127.0.0.1:47100', `GITHUB_TOKEN=${SECRETS.github}`, `using key ${SECRETS.openai} for the model`,
  `Authorization: Bearer ${SECRETS.bearer}`, `Cookie: session=${SECRETS.cookie}; theme=dark`, `{"client_secret": "${SECRETS.named}"}`,
  `fetch https://bot:${SECRETS.url}@example.invalid/hook`, `x-api-key: ${SECRETS.header}`,
].join('\n')
const assertClean = text => { for (const [name, value] of Object.entries(SECRETS)) assert.ok(!text.includes(value.slice(0, 12)), `${name} leaked`) }

const deadPid = spawnSync(process.execPath, ['-e', '']).pid

function setup(t, options = {}) {
  const { root } = tempDir(t, 'ic-k377-')
  const releases = join(root, options.dir ?? 'releases')
  const dataDir = join(root, 'data')
  mkdirSync(join(releases, 'reports'), { recursive: true })
  mkdirSync(dataDir)
  const update = { updateAvailable: true, latestVersion: '99.0.0', latestTag: 'v99.0.0' }
  const busy = { cards: 0, topics: 0 }
  const runs = []
  const sent = []
  function deploy({ args, onStep }) {
    const run = { args, onStep, killed: false }
    const done = new Promise((ok, fail) => Object.assign(run, { ok, fail }))
    done.catch(() => {})
    runs.push(run)
    return { pid: process.pid, done, kill() { run.killed = true; run.fail(new Error('killed')) } }
  }
  /** What a kernel of `commit` has after it started. */
  function kernel(commit = OLD, more = {}) {
    const updater = createSelfUpdater({
      dataDir, getUpdate: () => ({ ...update }), inFlight: () => ({ ...busy }), log: null, layout: { releases, commit }, platform: 'darwin',
      restartArgs: () => ['--label', 'test.kernel'], deploy, probeUp: async () => ({ pid: process.pid, sha: commit }), idlePollMs: 5,
      sendToChief: async text => { sent.push(text); return { topicId: 'topic-1', title: '总管', queued: false, queuePaused: false } }, ...options, ...more,
    })
    updater.setPort(PORT)
    t.after(() => updater.stop())
    return updater
  }
  const reportFile = join(releases, 'reports', 'r1.json')
  const base = {
    id: 'r1', status: 'waiting', ok: null, from: OLD, to: NEW, releases, dataDir, port: PORT, watchdogPid: process.pid,
    errLog: join(root, 'kernel.err.log'), restart: ['/bin/launchctl', 'kickstart', '-k', 'gui/501/test.kernel'], delayMs: 2000, windowMs: 120_000,
  }
  // Written after the update has started, as in life: an older report is not about this update.
  const beginReport = () => { base.startedAt = new Date().toISOString() }
  const writeReport = patch => writeFileSync(reportFile, JSON.stringify(Object.assign(base, patch)))
  const nextRun = n => waitUntil(() => runs[n], { label: `deployment run ${n + 1}` })
  const phase = (updater, wanted) => waitUntil(() => { const s = updater.getStatus(); return s.phase === wanted && s }, { label: `phase ${wanted}` })
  const saved = () => JSON.parse(readFileSync(join(dataDir, 'self-update.json'), 'utf8'))
  const builtResult = { status: 'built', ok: true, from: OLD, to: NEW, reused: false, source: { url: 'https://github.com/x', tree: TREE, archiveSha256: DIGEST, officialSha256: null } }
  /** Up to the moment the watchdog has taken over. */
  async function handOver(updater) {
    await updater.act({ action: 'start', version: '99.0.0' })
    runs[0].ok(builtResult)
    const second = await nextRun(1)
    beginReport()
    writeReport({})
    second.ok({ ...base, report: reportFile })
    await waitUntil(() => saved().report, { label: 'the report is noted' })
  }
  return { root, releases, dataDir, update, busy, runs, sent, kernel, base, beginReport, writeReport, reportFile, nextRun, phase, saved, builtResult, handOver }
}
const refused = (message, code = 'SELF_UPDATE_REFUSED') => err => { assert.match(err.message, message); assert.equal(err.code, code); assert.equal(err.status, 409); return true }

test('#377 成功路径：每一步的状态、进度和大小都来自脚本与部署报告，新内核给出结论', async t => {
  const k = setup(t)
  const old = k.kernel()
  assert.deepEqual([old.getStatus().phase, old.getStatus().to], ['available', { version: '99.0.0', tag: 'v99.0.0' }])
  const s = await old.act({ action: 'start', version: '99.0.0' })
  assert.deepEqual([s.phase, s.from, s.to, s.whenBusy, s.cancellable], ['downloading', { version: VERSION, commit: OLD }, { version: '99.0.0', tag: 'v99.0.0' }, 'wait', true])
  assert.equal(statSync(join(k.dataDir, 'self-update.json')).mode & 0o777, 0o600)

  const [build] = k.runs
  assert.deepEqual(build.args, ['--tag', 'v99.0.0', '--build-only', '--releases', k.releases, '--data-dir', k.dataDir, '--port', String(PORT)])
  build.onStep({ step: 'download', received: 0, total: null, elapsedMs: 0 })
  assert.deepEqual(old.getStatus().download, { received: 0, total: null, bytesPerSec: null })
  build.onStep({ step: 'download', received: 3000, total: null, elapsedMs: 1500 })
  assert.deepEqual(old.getStatus().download, { received: 3000, total: null, bytesPerSec: 2000 }, 'no total, so none is made up')
  build.onStep({ step: 'download', received: 4000, total: 8000, elapsedMs: 2000 })
  assert.deepEqual(old.getStatus().download, { received: 4000, total: 8000, bytesPerSec: 2000 })
  build.onStep({ step: 'verify', received: 8000 })
  assert.deepEqual([old.getStatus().phase, old.getStatus().download], ['verifying', { received: 8000, total: 8000, bytesPerSec: 2000 }])
  for (const step of ['dependencies', 'build']) {
    build.onStep({ step })
    assert.deepEqual([old.getStatus().phase, old.getStatus().step], ['installing', step])
  }
  build.onStep({ step: 'something new' })
  assert.equal(old.getStatus().step, 'build', 'an unknown step changes nothing')

  build.ok(k.builtResult)
  const switchRun = await k.nextRun(1)
  assert.deepEqual(switchRun.args, [NEW, '--label', 'test.kernel', '--delay', '2', '--releases', k.releases, '--data-dir', k.dataDir, '--port', String(PORT)])
  assert.deepEqual([old.getStatus().phase, old.getStatus().step, old.getStatus().cancellable], ['switching', 'backup', false])
  assert.deepEqual(old.getStatus().archive, { url: 'https://github.com/x', tree: TREE, sha256: DIGEST, official: null })
  k.beginReport()
  k.writeReport({})
  switchRun.ok({ ...k.base, report: k.reportFile })
  await waitUntil(() => k.saved().report, { label: 'the report is noted' })
  assert.equal(old.getStatus().phase, 'switching')
  k.writeReport({ status: 'observing' })
  assert.equal(old.getStatus().phase, 'restarting')

  const next = k.kernel(NEW)
  k.writeReport({ restartedAt: new Date().toISOString() })
  assert.equal(next.getStatus().phase, 'verifying_health')
  k.writeReport({ status: 'deployed', ok: true })
  const done = next.getStatus()
  assert.deepEqual([done.phase, done.failure, done.currentCommit, done.to.commit], ['succeeded', null, NEW, NEW])
  assert.ok(done.finishedAt >= done.startedAt)
  assert.equal(k.kernel(NEW).getStatus().phase, 'succeeded', 'another restart does not lose it')
  const kept = readFileSync(join(k.dataDir, 'self-update.json'))
  Object.assign(k.update, { latestVersion: '99.0.1', latestTag: 'v99.0.1' })
  const offer = k.kernel(NEW).getStatus()
  assert.deepEqual([offer.phase, offer.to.version], ['available', '99.0.1'], 'the message does not hide the next version')
  writeFileSync(join(k.dataDir, 'self-update.json'), kept)
  assert.equal(k.kernel('e'.repeat(40)).getStatus().phase, 'available', 'a later deployment makes it outdated')
  assert.ok(!existsSync(join(k.dataDir, 'self-update.json')))
})

test('#377 重启恢复：旧内核还没记下报告就停了，新内核自己找到它', async t => {
  const k = setup(t)
  const old = k.kernel()
  await old.act({ action: 'start', version: '99.0.0' })
  k.runs[0].ok(k.builtResult)
  await k.nextRun(1)
  k.beginReport()
  const file = join(k.dataDir, 'self-update.json')
  const atSwitch = readFileSync(file)
  await old.stop()
  writeFileSync(file, atSwitch)
  // The same version has been tried before. That report says nothing about this attempt.
  writeFileSync(join(k.releases, 'reports', 'r0.json'), JSON.stringify({ ...k.base, status: 'rolled_back', startedAt: '2026-01-01T00:00:00Z' }))
  assert.equal(k.kernel(NEW).getStatus().phase, 'switching', 'the script is still running, nothing to conclude yet')

  writeFileSync(join(k.releases, 'reports', 'r2.json'), JSON.stringify({ ...k.base, to: OLD, status: 'deployed' }))
  writeFileSync(join(k.releases, 'reports', 'r3.json'), '{ torn')
  k.writeReport({ status: 'deployed' })
  assert.equal(k.kernel(NEW).getStatus().phase, 'succeeded')
  assert.equal(k.saved().report, k.reportFile)
})

test('#377 陈旧状态：切换前内核停止，重启后如实报失败并清理残留', async t => {
  const k = setup(t)
  const old = k.kernel()
  await old.act({ action: 'start', version: '99.0.0' })
  k.runs[0].onStep({ step: 'dependencies' })
  await old.stop()
  assert.ok(k.runs[0].killed, 'a kernel that stops ends its script')
  assert.equal(k.saved().phase, 'installing')

  const orphan = `${NEW}.staging-${deadPid}-abc123`
  mkdirSync(join(k.releases, orphan))
  const s = k.kernel().getStatus()
  assert.deepEqual([s.phase, s.failure.stage, s.failure.message], ['failed', 'installing', '更新途中内核停止运行，没有切换版本'])
  await waitUntil(() => !readdirSync(k.releases).includes(orphan), { label: 'the staging directory is gone' })

  writeFileSync(join(k.dataDir, 'self-update.json'), JSON.stringify({ ...k.saved(), phase: 'switching', childPid: deadPid }))
  assert.deepEqual([k.kernel().getStatus().phase, k.kernel().getStatus().failure.stage], ['failed', 'switching'])
  for (const broken of ['', '{', '[]', '{"phase":"made up"}', '{"phase":"downloading","to":{"tag":"v1.2.3; rm -rf /"},"from":{"version":"1.0.0"}}']) {
    writeFileSync(join(k.dataDir, 'self-update.json'), broken)
    assert.equal(k.kernel().getStatus().phase, 'available', broken)
  }
})

test('#377 观察进程消失或超时：不再等待，也不当成成功', async t => {
  for (const [patch, message] of [[{ status: 'observing', watchdogPid: deadPid }, /观察进程中途退出，停在 observing/], [{ status: 'rolling_back', startedAt: '2026-01-01T00:00:00Z' }, /停在 rolling_back/]]) {
    const k = setup(t)
    await k.handOver(k.kernel())
    k.writeReport(patch)
    const s = k.kernel().getStatus()
    assert.equal(s.phase, 'failed')
    assert.match(s.failure.message, message)
  }
})

test('#377 回滚结果：退出码 3、4、1 对应不同状态、阶段和命令', async t => {
  const database = { restoreRequired: true, note: '新版做了不可逆迁移', restoreCommand: "node 'restore.mjs' --confirm-restore" }
  const failure = { reason: 'pid_changed', detail: '进程 11 已退出并被重新拉起为 12' }
  const cases = [
    [{ status: 'rolled_back', failure, database }, 'rolled_back', 'verifying_health', 3],
    [{ status: 'rolled_back', failure: { reason: 'restart_failed', detail: 'no such service' }, database }, 'rolled_back', 'restarting', 3],
    [{ status: 'rollback_failed', failure, rollbackFailure: { reason: 'not_ready', detail: '旧版没有应答' }, database }, 'failed', 'verifying_health', 4],
    [{ status: 'aborted', failure: { reason: 'not_started', detail: 'current 在等待期间被改动' } }, 'failed', 'switching', 1],
  ]
  for (const [report, phase, stage, exitCode] of cases) {
    const k = setup(t)
    await k.handOver(k.kernel())
    k.writeReport({ status: 'rolling_back' })
    assert.equal(k.kernel().getStatus().phase, 'rolling_back')
    k.writeReport(report)
    const s = k.kernel().getStatus()
    assert.deepEqual([s.phase, s.failure.stage, s.failure.exitCode], [phase, stage, exitCode], report.status)
    assert.ok(s.failure.message.includes(report.failure.detail))
    if (report.rollbackFailure) assert.match(s.failure.message, /回滚后：旧版没有应答/)
    assert.deepEqual(s.commands.map(c => c.id), ['retry', 'status', 'report', 'log', 'restart', ...(report.database ? ['restore'] : [])])
    assert.match(s.diagnostics, new RegExp(`退出码：${exitCode}`))
    assert.match(s.diagnostics, phase === 'rolled_back' ? /已自动回滚，正在运行 v/ : /结果：正在运行 v/)
  }
  // Nothing irreversible happened: the command that drops data is still there for a person, with its warning in the note.
  const k = setup(t)
  await k.handOver(k.kernel())
  k.writeReport({ status: 'rolled_back', failure, database: { restoreRequired: false, note: '保持原样', restoreCommand: 'x' } })
  assert.ok(!k.kernel().getStatus().commands.some(c => c.id === 'restore'))
})

test('#377 构建阶段失败：给出阶段、退出码和脱敏的原因，可以重试', async t => {
  const k = setup(t)
  const u = k.kernel()
  await u.act({ action: 'start', version: '99.0.0' })
  k.runs[0].onStep({ step: 'verify', received: 10 })
  k.runs[0].fail(Object.assign(new Error('下载内容与标签 v99.0.0 的提交不一致，已丢弃'), { exitCode: 1 }))
  const s = await k.phase(u, 'failed')
  assert.deepEqual([s.failure.stage, s.failure.exitCode, s.failure.message], ['verifying', 1, '下载内容与标签 v99.0.0 的提交不一致，已丢弃'])
  assert.deepEqual(s.commands.map(c => c.id), ['retry'])
  assert.equal(k.runs.length, 1, 'nothing was switched')
  assert.equal(k.kernel().getStatus().phase, 'failed', 'survives a restart')

  await u.act({ action: 'start', version: '99.0.0' })
  assert.deepEqual([u.getStatus().phase, u.getStatus().failure, k.runs.length], ['downloading', null, 2])
  k.runs[1].fail(new Error(`npm ci 失败（1）：${'x'.repeat(1000)}\nnpm error code E401 ${SECRETS.github}`))
  const long = await k.phase(u, 'failed')
  assert.ok(long.failure.message.length <= 401 && long.failure.log.endsWith('npm error code E401 <redacted>'), long.failure.log.slice(-80))
  await u.act({ action: 'dismiss' })
  assert.equal(u.getStatus().phase, 'available')
})

test('#377 拒绝：非发布目录、非 launchd、非法版本、地址不符、重复点击', async t => {
  const k = setup(t)
  const start = (u, more) => u.act({ action: 'start', version: '99.0.0', ...more })
  const checkout = join(k.root, 'checkout')
  mkdirSync(join(checkout, '.git'), { recursive: true })
  const unsupported = [
    [{ layout: null, root: checkout }, 'checkout', ['pull']],
    [{ layout: null, root: k.root }, 'not_release', []],
    [{ platform: 'linux' }, 'no_launchd', ['retry']],
    [{ restartArgs() { throw new Error('launchd 没有这个服务') } }, 'service', ['retry']],
  ]
  for (const [more, reason, ids] of unsupported) {
    const u = k.kernel(OLD, more)
    const s = u.getStatus()
    assert.deepEqual([s.phase, s.support.ok, s.support.reason, s.commands.map(c => c.id)], ['available', false, reason, ids])
    await assert.rejects(start(u), refused(/不支持应用内更新/), reason)
  }
  assert.equal(k.kernel(OLD, { layout: null, root: checkout }).getStatus().commands[0].command, `git -C '${checkout}' pull --ff-only && npm ci --prefix '${join(checkout, 'frontend')}'`)

  const u = k.kernel()
  await assert.rejects(start(u, { version: '98.0.0' }), refused(/最新版本是 v99\.0\.0/))
  await assert.rejects(start(u, { version: undefined }), refused(/最新版本是/))
  await assert.rejects(start(u, { whenBusy: 'now' }), /whenBusy/)
  for (const latestTag of ['99.0.0', 'v99.0.0+build', 'v99.0.0-rc.1', 'v99.0.0/../../evil', null]) {
    k.update.latestTag = latestTag
    assert.equal(u.getStatus().phase, 'idle', 'not offered')
    await assert.rejects(start(u), refused(/不是 vX\.Y\.Z 形式/), latestTag)
  }
  k.update.latestTag = 'v99.0.0'
  k.update.updateAvailable = false
  await assert.rejects(start(u), refused(/没有可以安装的新版本/))
  k.update.updateAvailable = true
  for (const up of [{ error: 'ECONNREFUSED' }, { pid: 1, sha: OLD }, { pid: process.pid, sha: NEW }]) {
    await assert.rejects(start(k.kernel(OLD, { probeUp: async () => up })), refused(/没有指向当前内核/))
  }
  assert.equal(k.runs.length, 0)
  assert.deepEqual(readdirSync(k.dataDir), [], 'a refusal leaves no state')

  const clicks = await Promise.allSettled([start(u), start(u), start(u)])
  assert.deepEqual(clicks.map(c => c.status), ['fulfilled', 'rejected', 'rejected'])
  for (const c of clicks.slice(1)) refused(/不能重复开始/)(c.reason)
  await assert.rejects(start(u), refused(/不能重复开始/))
  assert.equal(k.runs.length, 1)
  for (const action of ['dismiss', 'restart-now', 'report']) await assert.rejects(u.act({ action }), refused(/./), action)
  for (const input of [{ action: 'nope' }, {}, undefined]) await assert.rejects(u.act(input), /不支持的操作/)
})

test('#377 在飞保护：先问；等待到空闲才重启；可以改为立即重启；等待中可取消', async t => {
  const k = setup(t)
  const u = k.kernel()
  k.busy.cards = 2
  k.busy.topics = 1
  await assert.rejects(u.act({ action: 'start', version: '99.0.0' }), refused(/2 张任务卡和 1 个对话/, 'SELF_UPDATE_BUSY'))
  assert.equal(k.runs.length, 0)
  assert.deepEqual(u.getStatus().inFlight, { cards: 2, topics: 1 })

  await u.act({ action: 'start', version: '99.0.0', whenBusy: 'wait' })
  k.runs[0].ok(k.builtResult)
  const waiting = await k.phase(u, 'waiting_idle')
  assert.deepEqual([waiting.cancellable, waiting.to.commit, k.runs.length], [true, NEW, 1])
  k.busy.cards = 0
  assert.equal(k.runs.length, 1, 'one conversation is still running')
  await u.act({ action: 'cancel' })
  assert.deepEqual([u.getStatus().phase, k.runs.length], ['available', 1])
  await assert.rejects(u.act({ action: 'cancel' }), refused(/现在不能取消/))

  await u.act({ action: 'start', version: '99.0.0', whenBusy: 'wait' })
  k.runs[1].ok(k.builtResult)
  await k.phase(u, 'waiting_idle')
  k.busy.topics = 0
  await k.nextRun(2)
  assert.equal(u.getStatus().phase, 'switching')
  await assert.rejects(u.act({ action: 'cancel' }), refused(/现在不能取消/))
  k.runs[2].fail(new Error('磁盘空间不足'))
  assert.equal((await k.phase(u, 'failed')).failure.stage, 'switching')

  // Idle when it starts, busy when the build is through: asked again there.
  await u.act({ action: 'start', version: '99.0.0' })
  k.busy.cards = 1
  k.runs[3].ok(k.builtResult)
  await k.phase(u, 'waiting_idle')
  await u.act({ action: 'restart-now' })
  await k.nextRun(4)
  assert.equal(u.getStatus().whenBusy, 'interrupt')
  k.runs[4].fail(new Error('x'))
  await k.phase(u, 'failed')

  await u.act({ action: 'start', version: '99.0.0', whenBusy: 'interrupt' })
  k.runs[5].ok(k.builtResult)
  await k.nextRun(6)
})

test('#377 下载或构建中取消：脚本被结束，状态清空，可以重新开始', async t => {
  const k = setup(t)
  const u = k.kernel()
  await u.act({ action: 'start', version: '99.0.0' })
  const s = await u.act({ action: 'cancel' })
  assert.deepEqual([s.phase, k.runs[0].killed, existsSync(join(k.dataDir, 'self-update.json'))], ['available', true, false])
  k.runs[0].onStep({ step: 'build' })
  assert.equal(u.getStatus().phase, 'available', 'a late line of the old run changes nothing')
  await u.act({ action: 'start', version: '99.0.0' })
  assert.equal(k.runs.length, 2)
})

test('#377 命令带真实参数，含空格和引号的路径也能直接执行', { skip: process.platform === 'win32' && 'POSIX only' }, async t => {
  const k = setup(t, { dir: "my 'own' releases" })
  await k.handOver(k.kernel())
  k.writeReport({ status: 'rolled_back', failure: { reason: 'exited', detail: 'x' } })
  const commands = Object.fromEntries(k.kernel().getStatus().commands.map(c => [c.id, c.command]))
  const words = command => execFileSync('/bin/sh', ['-c', `set -- ${command}\nprintf '%s\\n' "$@"`], { encoding: 'utf8' }).trimEnd().split('\n')
  const retry = words(commands.retry).filter(w => !w.startsWith('INFINITE_CODE_HOME='))
  assert.deepEqual(retry, [
    process.execPath, join(k.releases, 'current', 'scripts', 'deploy-release.mjs'), '--tag', 'v99.0.0', '--releases', k.releases,
    '--data-dir', k.dataDir, '--port', String(PORT), '--label', 'test.kernel', '--wait',
  ])
  assert.deepEqual(words(commands.report), ['cat', k.reportFile])
  assert.deepEqual(words(commands.log), ['tail', '-n', '80', k.base.errLog])
  assert.equal(commands.restart, '/bin/launchctl kickstart -k gui/501/test.kernel')
  assert.match(commands.status, new RegExp(`^curl -sS http://127\\.0\\.0\\.1:${PORT}/up; readlink `))
})

test('#377 诊断脱敏：日志、错误原文和发给总管的内容都不含凭据', async t => {
  const k = setup(t)
  await k.handOver(k.kernel())
  const before = 'an older problem\n'
  writeFileSync(k.base.errLog, before + leakyLog + '\nwritten by the previous version after the rollback')
  k.writeReport({
    status: 'rolled_back',
    failure: { reason: 'exited', detail: `进程退出 token=${SECRETS.named}`, errLogRange: [before.length, Buffer.byteLength(before + leakyLog)] },
  })
  const u = k.kernel()
  const s = u.getStatus()
  assert.match(s.failure.log, /EADDRINUSE/)
  assert.doesNotMatch(s.failure.log, /older problem|previous version/, 'only what the failed version wrote')
  await u.act({ action: 'report' })
  for (const text of [JSON.stringify(u.getStatus()), k.sent[0], readFileSync(join(k.dataDir, 'self-update.json'), 'utf8')]) assertClean(text)
  assert.match(k.sent[0], /不要自己执行部署、重启或恢复命令/)
  assert.match(k.sent[0], new RegExp(`v${VERSION.replaceAll('.', '\\.')} → v99\\.0\\.0`))

  assertClean(redactLog(leakyLog))
  // Cut in the middle of a token: what is left of it must not get through either.
  for (let max = 10; max < 200; max += 7) assertClean(redactLog(leakyLog, max))
  assert.equal(redactLog('a plain line, tokens: 12'), 'a plain line, tokens: <redacted>')
})

test('#377 发给总管：只发一次，失败时不显示已发送', async t => {
  const k = setup(t)
  const u = k.kernel(OLD, { sendToChief: async text => {
    if (k.sent.push(text) === 1) throw Object.assign(new Error('没有可用的总管话题'), { status: 409, code: 'SELF_UPDATE_REFUSED' })
    return { topicId: 'topic-1', title: '总管', queued: true, queuePaused: false }
  } })
  await assert.rejects(u.act({ action: 'report' }), refused(/没有需要上报/))
  await u.act({ action: 'start', version: '99.0.0' })
  k.runs[0].fail(new Error('没有网络'))
  await k.phase(u, 'failed')
  await assert.rejects(u.act({ action: 'report' }), refused(/没有可用的总管话题/))
  assert.equal(u.getStatus().reported, null)
  const both = await Promise.allSettled([u.act({ action: 'report' }), u.act({ action: 'report' })])
  assert.deepEqual(both.map(r => r.status), ['fulfilled', 'rejected'])
  const { at, ...reported } = u.getStatus().reported
  assert.deepEqual(reported, { topicId: 'topic-1', title: '总管', queued: true, queuePaused: false })
  assert.ok(at)
  await u.act({ action: 'report' })
  assert.equal(k.sent.length, 2)
})

test('#377 只有 launchd 从 current 启动的本进程才可以更新自己', { skip: process.platform === 'win32' && 'POSIX only' }, t => {
  const { root } = tempDir(t, 'ic-k377-')
  const dir = join(root, 'releases', OLD)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.release-meta.json'), JSON.stringify({ commitSha: OLD }))
  symlinkSync(OLD, join(root, 'releases', 'current'))
  const entry = join(root, 'releases', 'current', 'main.mjs')
  assert.deepEqual(releaseLayout({ root: dir, entry }), { releases: join(root, 'releases'), commit: OLD })
  assert.equal(releaseLayout({ root: dir, entry: join(dir, 'main.mjs') }), null, 'started without the link: a restart would start the same version')
  assert.equal(releaseLayout({ root, entry: join(root, 'main.mjs') }), null)
  assert.equal(releaseLayout(), null, 'this checkout')

  const releases = join(root, 'releases')
  const printed = (pid, path = entry) => (_command, args) => `${args[1]} = {\n\tpath = /x.plist\n\targuments = {\n\t\t/usr/bin/node\n\t\t${path}\n\t}\n\tstderr path = /x.log\n\tpid = ${pid}\n}\n`
  const args = more => launchdRestartArgs({ releases, env: { XPC_SERVICE_NAME: 'my.kernel' }, pid: 42, ...more })
  assert.deepEqual(args({ run: printed(42) }), ['--label', 'my.kernel'])
  assert.deepEqual(args({ run: printed(42), env: { XPC_SERVICE_NAME: '0' } }), ['--label', 'ai.infinite-code.kernel'])
  assert.throws(() => args({ run: printed(43) }), /不是当前内核/)
  assert.throws(() => args({ run: printed(42, '/repo/main.mjs') }), /启动的不是/)
  assert.throws(() => args({ run() { throw new Error('Could not find service') } }), /Could not find service/)
})

test('#377 RPC：内核的更新状态、在飞数量和总管通道；没有对应的 MCP 工具', async t => {
  const { root, defer } = tempDir(t, 'ic-k377-')
  const dataDir = join(root, 'data')
  mkdirSync(join(root, 'releases', 'reports'), { recursive: true })
  const prompts = []
  const running = new Set()
  const runtime = {
    createSession: async () => ({ id: `s-${prompts.length}` }), getSession: id => ({ id }), isRunning: id => running.has(id), listSessions: () => [],
    async run(sessionId, content) { prompts.push(content); running.add(sessionId); return { runId: `run-${prompts.length}` } },
    async stop(id) { running.delete(id); return { ok: true } },
  }
  const release = { tag_name: 'v99.0.0', name: 'x', published_at: '2026-01-01T00:00:00Z', html_url: 'https://github.com/wuyangfan234/WishRun/releases/tag/v99.0.0' }
  let run
  const core = createCoreEngine({
    dataDir, runtime, log: { info() {}, warn() {}, error() {}, debug() {} }, updateFetch: async () => Response.json(release),
    selfUpdate: {
      layout: { releases: join(root, 'releases'), commit: OLD }, platform: 'darwin', restartArgs: () => ['--label', 'x'],
      probeUp: async () => ({ pid: process.pid, sha: OLD }), deploy: () => { const child = { done: new Promise((ok, fail) => { run = { ok, fail } }), kill() { run.fail(new Error('killed')) } }; return child },
    },
  })
  defer(() => core.dispose())
  core.selfUpdater.setPort(PORT)
  const rpc = (action, more) => core.dispatchRpc('self-update-action', { action, ...more })

  assert.equal((await core.dispatchRpc('get-self-update')).phase, 'idle')
  await core.updateChecker.checkNow()
  assert.equal((await core.dispatchRpc('get-self-update')).phase, 'available')
  await rpc('start', { version: '99.0.0' })
  run.fail(new Error('没有网络'))
  await waitUntil(async () => (await core.dispatchRpc('get-self-update')).phase === 'failed', { label: 'the failure' })

  await assert.rejects(rpc('report'), refused(/没有可用的总管话题。请先复制诊断信息/))
  assert.equal((await core.dispatchRpc('get-self-update')).reported, null)
  const { db } = core.orchestrator
  const topics = []
  for (const title of ['较早的总管话题', '最近的总管话题', '交给执行者的话题']) {
    await waitUntil(() => Date.now() > (topics.at(-1)?.updatedAt ?? 0), { label: 'a later moment' })
    topics.push(db.createTopic({ title }))
  }
  db.setTopicExecutor(topics[2].id, 'agent-x')
  const s = await rpc('report')
  assert.deepEqual([s.reported.topicId, s.reported.title], [topics[1].id, '最近的总管话题'])
  assert.equal(prompts.length, 1)
  assert.match(JSON.stringify(prompts[0]), /应用内更新失败了/)
  assert.ok(db.listTopicMessages(topics[1].id).messages.some(m => m.role === 'user' && m.content.includes('没有网络')))
  assert.deepEqual(s.inFlight, { cards: 0, topics: 1 }, 'the conversation it started counts itself')
  await assert.rejects(rpc('start', { version: '99.0.0' }), refused(/0 张任务卡和 1 个对话/, 'SELF_UPDATE_BUSY'))
  assert.ok(!NATIVE_MCP_TOOL_NAMES.some(name => /self.?update/.test(name)))
  assert.ok(SELF_UPDATE_PHASES.includes('waiting_idle'))
})
