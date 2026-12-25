// #361 A private world for the deployment scripts: a small Git repo whose commits hold a fake kernel, a releases directory,
// two databases, a port, and a supervisor in this process that keeps the kernel alive as launchd does. SIGUSR2 to it
// stands for `launchctl kickstart -k`.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, copyFileSync, mkdirSync, openSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { probe } from '../../scripts/deploy-watchdog.mjs'
import { BACKUP_DATABASES } from '../../src/core/backup.mjs'
import { waitUntil } from './deterministic.mjs'
import { cleanKernelEnv } from './spawn-env.mjs'
import { tempDir } from './temp-dir.mjs'

const DEPLOY = fileURLToPath(new URL('../../scripts/deploy-release.mjs', import.meta.url))
const FAKE_KERNEL = fileURLToPath(new URL('../fixtures/fake-release-kernel.mjs', import.meta.url))

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  server.close()
  await once(server, 'close')
  return port
}

export function put(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), content)
  }
}

export async function releaseSandbox(t, prefix) {
  const { root, defer } = tempDir(t, prefix)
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
