// @tier integration @area ops
// #361 scripts/deploy-release.mjs and scripts/deploy-watchdog.mjs as real processes. Everything is made up and private:
// a small Git repo whose commits hold a fake kernel, a releases directory, two databases, a port, and a supervisor in
// this process that keeps the kernel alive as launchd does. SIGUSR2 to it stands for `launchctl kickstart -k`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { launchdService, describe } from '../scripts/deploy-release.mjs'
import { databaseAdvice, observe, pointCurrent, probe, pruneReleases } from '../scripts/deploy-watchdog.mjs'
import { BACKUP_DATABASES } from '../src/core/backup.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { cleanKernelEnv } from './helpers/spawn-env.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const DEPLOY = fileURLToPath(new URL('../scripts/deploy-release.mjs', import.meta.url))
const FAKE_KERNEL = fileURLToPath(new URL('./fixtures/fake-release-kernel.mjs', import.meta.url))
const PLIST = new URL('../docs/launchd/ai.infinite-code.kernel.plist', import.meta.url)
const posixTest = (name, fn) => test(name, { skip: process.platform === 'win32' && 'POSIX only' }, fn)

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  server.close()
  await once(server, 'close')
  return port
}

function put(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), content)
  }
}

async function setup(t) {
  const { root, defer } = tempDir(t, 'ic-k361-')
  const [repo, home, dataDir, installed] = ['repo', 'home', 'data', 'installed'].map(name => join(root, name))
  const releases = join(home, 'releases')
  const errLog = join(root, 'kernel.err.log')
  const port = await freePort()
  for (const dir of [repo, home, dataDir]) mkdirSync(dir)

  // As in a worktree: the installed packages are elsewhere and frontend/node_modules is a link to them.
  put(installed, {
    '.package-lock.json': JSON.stringify({ packages: { 'node_modules/dep': { version: '1.0.0' } } }),
    'dep/index.js': 'installed',
  })
  put(repo, {
    '.gitignore': '/frontend/node_modules\n/web/dist/\n',
    'package.json': JSON.stringify({ name: 'fake', scripts: { 'build:web': 'node frontend/build.mjs' } }),
    'frontend/package-lock.json': JSON.stringify({ packages: { '': {}, 'node_modules/dep': { version: '1.0.0' }, 'node_modules/other-os': { version: '1.0.0', optional: true } } }),
    // Says what it found, then does what `npm ci` would do to the packages.
    'frontend/build.mjs': `import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
const at = path => new URL(path, import.meta.url)
const seen = { link: lstatSync(at('./node_modules')).isSymbolicLink(), dep: readFileSync(at('./node_modules/dep/index.js'), 'utf8') }
rmSync(at('./node_modules/dep'), { recursive: true })
mkdirSync(at('../web/dist/'), { recursive: true })
for (const name of ['index.html', 'app.js', 'app.css']) writeFileSync(at('../web/dist/' + name), JSON.stringify(seen))
`,
    'evidence/shot.png': 'large',
  })
  copyFileSync(FAKE_KERNEL, join(repo, 'main.mjs'))
  symlinkSync(installed, join(repo, 'frontend', 'node_modules'))
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim()
  git('init', '-q')
  const commit = (mode, files = {}) => {
    put(repo, { 'mode.txt': mode, 'serial.txt': String(Math.random()), ...files })
    git('add', '-A')
    git('commit', '-qm', mode)
    return git('rev-parse', 'HEAD')
  }

  const db = (name, fn) => { const d = new DatabaseSync(join(dataDir, name)); try { return fn(d) } finally { d.close() } }
  for (const name of BACKUP_DATABASES) db(name, d => d.exec('PRAGMA journal_mode = WAL; CREATE TABLE written (mode TEXT)'))
  const written = () => db('infinite-code.sqlite', d => d.prepare('SELECT DISTINCT mode FROM written ORDER BY mode').all().map(r => r.mode))

  // ---- the supervisor
  let child = null
  let running = false
  function start() {
    running = true
    const fd = openSync(errLog, 'a')
    child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(releases, 'current', 'main.mjs')], {
      stdio: ['ignore', 'ignore', fd], env: { PATH: process.env.PATH, FAKE_PORT: String(port), FAKE_DATA_DIR: dataDir },
    })
    closeSync(fd)
    child.once('exit', () => { child = null; if (running) setTimeout(() => { if (running && !child) start() }, 50) })
  }
  async function stop() {
    running = false
    if (!child) return
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
  }
  const kick = () => child?.kill('SIGKILL')
  process.on('SIGUSR2', kick)
  defer(async () => { process.off('SIGUSR2', kick); await stop() })

  const env = cleanKernelEnv({ HOME: home, INFINITE_CODE_HOME: home, npm_config_update_notifier: 'false' })
  async function deploy(...args) {
    const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', DEPLOY, '--json', '--repo', repo, '--data-dir', dataDir, '--port', String(port), ...args], {
      env, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    p.stdout.on('data', c => { out += c })
    p.stderr.on('data', c => { err += c })
    const [code] = await once(p, 'close')
    assert.ok(out, err)
    return { code, ...JSON.parse(out) }
  }
  const change = (sha, { window = 60, wait = true } = {}) => deploy(
    sha, '--restart-command', `/bin/kill -USR2 ${process.pid}`, '--err-log', errLog, '--window', String(window), '--stable', '1', ...(wait ? ['--wait'] : []),
  )
  const up = sha => waitUntil(async () => { const r = await probe(port); return r.sha === sha && r }, { timeoutMs: 30_000, label: `/up of ${sha}` })
  /** The first release, running under the supervisor. */
  async function live() {
    const sha = commit('ok')
    const r = await deploy(sha, '--init')
    assert.deepEqual([r.code, r.status, readlinkSync(join(releases, 'current'))], [0, 'initialized', sha], JSON.stringify(r))
    start()
    return { sha, ...await up(sha) }
  }
  const current = () => readlinkSync(join(releases, 'current'))
  const leftovers = () => readdirSync(releases).filter(name => /staging|\.current-|\.lock$/.test(name))
  return { root, repo, installed, releases, dataDir, port, errLog, git, commit, db, written, start, stop, deploy, change, live, up, current, leftovers }
}

posixTest('#361 正常发布：发布目录只来自指定提交，发起进程退出后仍完成切换与观察', async t => {
  const k = await setup(t)
  const old = await k.live()
  const next = k.commit('ok', { 'src/a b.txt': 'committed' })
  // The working tree moves on, uncommitted. None of it may get into the release.
  put(k.repo, { 'mode.txt': 'silent', 'src/a b.txt': 'dirty', 'untracked.txt': 'x' })
  rmSync(join(k.repo, 'serial.txt'))

  const handedOver = await k.change(next, { wait: false })
  assert.equal(handedOver.code, 0, JSON.stringify(handedOver))
  assert.ok(['waiting', 'observing', 'deployed'].includes(handedOver.status), handedOver.status)
  const report = await waitUntil(() => { const r = JSON.parse(readFileSync(handedOver.report, 'utf8')); return r.finishedAt && r }, { timeoutMs: 60_000, label: 'final report' })
  assert.deepEqual([report.status, report.ok, report.from, report.to, k.current()], ['deployed', true, old.sha, next, next], JSON.stringify(report))
  assert.equal(report.running.sha, next)
  assert.notEqual(report.running.pid, old.pid)
  assert.deepEqual(await probe(k.port), report.running, 'the process that was watched is the one that serves')
  assert.ok(existsSync(join(report.backup, 'manifest.json')))
  assert.match(report.backup, /deploy-/)

  const dir = join(k.releases, next)
  const listed = k.git('-c', 'core.quotePath=false', 'ls-tree', '-r', next).split('\n').map(line => /^\d+ blob (\w+)\t(.+)$/.exec(line).slice(1))
  const blob = path => { const b = readFileSync(join(dir, path)); return createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex') }
  const expected = listed.filter(([, path]) => path !== 'evidence/shot.png')
  assert.deepEqual(expected.map(([, path]) => [blob(path), path]), expected)
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => !e.isDirectory()).map(e => join(e.parentPath, e.name).slice(dir.length + 1)).sort()
  const built = ['.release-meta.json', 'web/dist/app.css', 'web/dist/app.js', 'web/dist/index.html']
  assert.deepEqual(files, [...expected.map(([, path]) => path), ...built].sort(), 'the commit and the build, nothing else')

  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'web/dist/app.js'), 'utf8')), { link: false, dep: 'installed' })
  assert.equal(readFileSync(join(k.installed, 'dep/index.js'), 'utf8'), 'installed', 'the packages of the repo are out of reach')
  assert.equal(lstatSync(join(k.repo, 'frontend/node_modules')).isSymbolicLink(), true)
  assert.deepEqual(k.leftovers(), [])
  const again = await k.change(next)
  assert.deepEqual([again.code, again.ok], [1, false])
  assert.match(again.error, /已经是当前版本/)
})

posixTest('#361 新版一直不应答：超时后切回上一版本并恢复应答', async t => {
  const k = await setup(t)
  const old = await k.live()
  const bad = k.commit('silent')
  const r = await k.change(bad, { window: 10 })
  assert.deepEqual([r.code, r.status, r.failure.reason, r.running?.sha, k.current()], [3, 'rolled_back', 'not_ready', old.sha, old.sha], JSON.stringify(r))
  assert.notEqual(r.running.pid, old.pid)
  assert.deepEqual(await probe(k.port), r.running)
  assert.equal(existsSync(join(k.releases, bad)), true, 'kept to look into')
  assert.deepEqual(k.leftovers(), [])
})

posixTest('#361 新版应答后随即崩溃：识别进程退出或变化并回滚', async t => {
  const k = await setup(t)
  const old = await k.live()
  const r = await k.change(k.commit('crash'))
  assert.deepEqual([r.code, r.status, r.running?.sha, k.current()], [3, 'rolled_back', old.sha, old.sha], JSON.stringify(r))
  assert.ok(['exited', 'pid_changed'].includes(r.failure.reason), r.failure.reason)
})

posixTest('#361 迁移失败：只回滚代码，新写入的数据保留，并给出人工恢复命令', async t => {
  const k = await setup(t)
  const old = await k.live()
  const r = await k.change(k.commit('migration'))
  assert.deepEqual([r.code, r.status, r.failure.reason, r.failure.database.code, k.current()], [3, 'rolled_back', 'database', 'DB_MIGRATION_FAILED', old.sha], JSON.stringify(r))
  assert.deepEqual([r.database.restored, r.database.restoreRequired, r.database.backup], [false, false, r.backup])
  assert.match(r.database.restoreCommand, /restore-backup\.mjs' --group '.*\/deploy-.*' --in-place --confirm-restore/)
  assert.deepEqual(k.written(), ['migration', 'ok'], 'what the new version wrote is still there')
  assert.doesNotMatch(describe(r, true).split('\n').at(-2), /\x1b\[31m/)
})

posixTest('#361 不可逆迁移：不自动恢复数据库，标红提示，人工命令可用', async t => {
  const k = await setup(t)
  const old = await k.live()
  const r = await k.change(k.commit('irreversible'))
  assert.deepEqual([r.code, r.status, r.rollbackFailure?.database.code, k.current()], [4, 'rollback_failed', 'DB_SCHEMA_NEWER', old.sha], JSON.stringify(r))
  assert.deepEqual([r.database.restored, r.database.restoreRequired], [false, true])
  assert.match(describe(r, true), /\x1b\[31m[^\n]*不可逆迁移/)

  await k.stop()
  assert.ok(k.written().includes('irreversible'), 'nothing was restored without being asked')
  execFileSync('/bin/sh', ['-c', r.database.restoreCommand], { stdio: 'pipe' })
  assert.deepEqual(k.written(), ['ok'])
  k.start()
  await k.up(old.sha)
})

posixTest('#361 备份或构建失败：不切换 current，不动运行中的进程，不留半成品', async t => {
  const k = await setup(t)
  const old = await k.live()
  const untouched = async what => {
    assert.equal(k.current(), old.sha, what)
    assert.equal((await probe(k.port)).pid, old.pid, what)
    assert.deepEqual(k.leftovers(), [], what)
    assert.equal(existsSync(join(k.releases, 'reports')), false, what)
  }
  const good = k.commit('ok')
  const database = join(k.dataDir, 'kernel.sqlite')
  renameSync(database, `${database}.away`)
  const backup = await k.change(good)
  assert.deepEqual([backup.code, backup.ok], [1, false])
  assert.match(backup.error, /找不到数据库文件/)
  await untouched('backup')
  renameSync(`${database}.away`, database)

  const broken = k.commit('ok', { 'frontend/build.mjs': 'process.exit(7)' })
  const build = await k.change(broken)
  assert.equal(build.code, 1)
  assert.match(build.error, /npm run build:web 失败/)
  assert.equal(existsSync(join(k.releases, broken)), false)
  await untouched('build')

  const newer = k.commit('ok', { 'frontend/package-lock.json': JSON.stringify({ packages: { 'node_modules/dep': { version: '2.0.0' } } }) })
  const packages = await k.change(newer)
  assert.equal(packages.code, 1)
  assert.match(packages.error, /package-lock\.json 不一致.*npm ci/)
  await untouched('packages')
})

posixTest('#361 重启命令失败：指针切回，仍在运行的旧进程不受影响', async t => {
  const k = await setup(t)
  const old = await k.live()
  const r = await k.deploy(k.commit('ok'), '--restart-command', 'echo no such service >&2; exit 113', '--window', '60', '--stable', '1', '--wait')
  assert.deepEqual([r.code, r.status, r.failure.reason, r.running?.pid, k.current()], [3, 'rolled_back', 'restart_failed', old.pid, old.sha], JSON.stringify(r))
  assert.match(r.failure.detail, /no such service/)
})

posixTest('#361 清理旧版本：不删当前与上一版本，回收中断部署的残留', async t => {
  const { root } = tempDir(t, 'ic-k361-')
  const sha = n => String(n).repeat(40)
  for (const n of [1, 2, 3, 4, 5]) put(root, { [`${sha(n)}/.release-meta.json`]: JSON.stringify({ commitSha: sha(n), builtAt: `2026-01-0${n}T00:00:00Z` }) })
  const gone = spawn(process.execPath, ['-e', ''])
  await once(gone, 'exit')
  put(root, {
    [`${sha(6)}.staging-${gone.pid}-aaaaaa/x`]: '', [`${sha(6)}.staging-${gone.pid}-aaaaaa.tar`]: '', [`${sha(7)}.staging-${process.pid}-bbbbbb/x`]: '',
    'reports/r.json': '{}', 'notes.txt': '',
  })
  pointCurrent(root, sha(1))
  // Back on the oldest release: age alone would remove both the current and the previous one.
  const r = await pruneReleases({ releases: root, keep: 3, spare: [sha(1), sha(2)] })
  assert.deepEqual([r.kept.sort(), r.removed.sort(), r.errors], [[sha(1), sha(2), sha(5)], [sha(3), sha(4)], []])
  assert.deepEqual(readdirSync(root).sort(), [sha(1), sha(2), sha(5), `${sha(7)}.staging-${process.pid}-bbbbbb`, 'current', 'notes.txt', 'reports'].sort())
})

test('#361 观察：只认目标提交，被替换的版本仍在应答或报错都不影响判断，稳定期内换进程算失败', async t => {
  const { root, defer } = tempDir(t, 'ic-k361-')
  const [sha, other] = ['a', 'b'].map(c => c.repeat(40))
  const errLog = join(root, 'err.log')
  const answers = []
  const server = createServer((req, res) => {
    const next = answers.length > 1 ? answers.shift() : answers[0]
    if (!next) return res.writeHead(404).end('{}')
    res.end(JSON.stringify({ ok: true, sha, ...next }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  defer(() => server.close())
  const report = (commit, category) => JSON.stringify({ ok: false, code: 'DB_X', category, message: 'm', sha: commit }) + '\n'
  const watch = (list, { log = '', ...options } = {}) => {
    answers.splice(0, Infinity, ...list)
    writeFileSync(errLog, log)
    return observe({ port: server.address().port, sha, errLog, logOffset: 0, windowMs: 60_000, stableMs: 30, pollMs: 10, ...options })
  }
  const mine = { pid: process.pid }
  const old = { pid: process.ppid, sha: other }
  assert.equal((await watch([old, undefined, old, mine], { log: report(other, 'corrupt') })).up.pid, process.pid)
  assert.equal((await watch([old], { windowMs: 50 })).failure.reason, 'sha_mismatch')
  assert.equal((await watch([{ ...mine, sha: null }], { windowMs: 50 })).failure.reason, 'sha_mismatch')
  assert.equal((await watch([undefined], { windowMs: 50 })).failure.reason, 'not_ready')
  assert.equal((await watch([mine, mine, { pid: 8 }])).failure.reason, 'pid_changed')
  assert.equal((await watch([undefined], { log: report(sha, 'corrupt') + 'later line\n' })).failure.reason, 'database')
  // Reported by an earlier attempt, and one that may pass by itself.
  assert.equal((await watch([undefined, mine], { log: report(sha, 'corrupt'), logOffset: report(sha, 'corrupt').length })).up.pid, process.pid)
  assert.equal((await watch([undefined, mine], { log: report(sha, 'locked') })).up.pid, process.pid)
  // One lost answer starts the count again: 1 + 4 answers, not 4.
  assert.equal((await watch([mine, undefined, mine, mine, mine, mine, { pid: 9 }])).up.pid, process.pid)
  assert.deepEqual(answers, [{ pid: 9 }])
})

test('#361 launchd：只接受从 current 启动的服务，日志与 plist 路径取自已加载的定义', () => {
  const printed = main => `gui/501/x = {\n\tpath = /L/x.plist\n\ttype = LaunchAgent\n\n\tprogram = /bin/node\n\targuments = {\n\t\t/bin/node\n\t\t${main}\n\t}\n\n\tstdout path = /l/out.log\n\tstderr path = /l/err.log\n}\n`
  const service = main => launchdService({ label: 'x', releases: '/r', uid: 501, run: (...args) => { assert.deepEqual(args, ['/bin/launchctl', ['print', 'gui/501/x']]); return printed(main) } })
  assert.deepEqual(service(join('/r', 'current', 'main.mjs')), {
    target: 'gui/501/x', plist: '/L/x.plist', errLog: '/l/err.log', restart: ['/bin/launchctl', 'kickstart', '-k', 'gui/501/x'],
  })
  assert.throws(() => service('/repo/main.mjs'), /启动的不是/)
})

test('#361 launchd 下的人工恢复命令先停服、再恢复、最后重新加载，读不出数据库版本时如实说明', t => {
  const { root } = tempDir(t, 'ic-k361-')
  const advice = databaseAdvice({ dataDir: root, backup: "/b/it's", port: 1, service: { target: 'gui/501/x', plist: '/L/x.plist' } })
  assert.deepEqual([advice.restored, advice.restoreRequired], [false, null])
  assert.match(advice.restoreCommand, /^launchctl bootout 'gui\/501\/x'; node '.*restore-backup\.mjs' --group '\/b\/it'\\''s' --in-place --confirm-restore .*--port 1 && launchctl bootstrap 'gui\/501' '\/L\/x\.plist'$/)
})

test('#361 plist 模板从 current 启动，工作目录一致，快速失败时限速拉起', () => {
  const plist = readFileSync(PLIST, 'utf8')
  const releases = '/Users/YOUR_USER/.infinite-code/releases/current'
  assert.ok(plist.includes(`<string>${releases}/main.mjs</string>`))
  assert.match(plist, new RegExp(`<key>WorkingDirectory</key>\\s*<string>${releases}</string>`))
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>30<\/integer>/)
  assert.match(plist, /autostart\.disabled<\/key>\s*<false\/>/)
  if (process.platform === 'darwin') execFileSync('/usr/bin/plutil', ['-lint', fileURLToPath(PLIST)])
})
