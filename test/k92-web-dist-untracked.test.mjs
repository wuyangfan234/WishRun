// @tier integration @area ops
// #92 web/dist/ 移出版本控制：产物不入库、.gitignore 规则、ensure 新鲜/落后判定与 fail-closed、doctor 落后 warn。
// 判定用例全部在临时目录里做（纯函数 + 注入 spawn）；只有「真实构建失败」一条起真子进程（临时仓无 node_modules）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const ENSURE_URL = new URL('../scripts/ensure-web-dist.mjs', import.meta.url)
const loadEnsure = () => import(ENSURE_URL)

const T_OLD = new Date('2026-01-01T00:00:00Z')
const T_NEW = new Date('2026-06-01T00:00:00Z')

function makeRepo({ dist = true } = {}) {
  const root = makeTempRoot('ic-k92-')
  const files = {
    'frontend/src/App.jsx': 'export default 1\n',
    'frontend/src/lib/x.js': 'export const x = 1\n',
    'frontend/build.mjs': '// build\n',
    'frontend/package.json': '{}\n',
    'frontend/package-lock.json': '{}\n',
    'src/shared/s.mjs': 'export const s = 1\n',
  }
  if (dist) Object.assign(files, { 'web/dist/index.html': '<html>', 'web/dist/app.js': 'x', 'web/dist/app.css': 'y' })
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true })
    writeFileSync(join(root, rel), body)
    utimesSync(join(root, rel), T_OLD, T_OLD)
  }
  if (dist) for (const f of ['index.html', 'app.js', 'app.css']) utimesSync(join(root, 'web/dist', f), T_NEW, T_NEW)
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

const silentLog = () => {
  const lines = { info: [], warn: [], error: [] }
  return { lines, log: { info: m => lines.info.push(m), warn: m => lines.warn.push(m), error: m => lines.error.push(m) } }
}

// ── 1. 产物不入库 ──────────────────────────────────────────────────────────────────────────────────────────
test('#92 git index tracks nothing under web/dist', () => {
  let inRepo = true
  try { execFileSync('git', ['-C', ROOT, 'rev-parse', '--is-inside-work-tree'], { stdio: 'pipe' }) } catch { inRepo = false }
  if (!inRepo) {
    // `git archive` copy: no index at all, so nothing can be tracked; make sure we really are outside any repo.
    assert.equal(existsSync(join(ROOT, '.git')), false)
    return
  }
  const out = execFileSync('git', ['-C', ROOT, 'ls-files', '--', 'web/dist'], { encoding: 'utf8' })
  assert.equal(out.trim(), '', `web/dist must not be committed, got:\n${out}`)
  const logo = execFileSync('git', ['-C', ROOT, 'ls-files', '--', 'web/logo.svg'], { encoding: 'utf8' })
  assert.equal(logo.trim(), 'web/logo.svg', 'brand assets stay committed')
})

test('#92 .gitignore ignores web/dist/ and frontend/node_modules but not web/logo.svg', () => {
  const gi = readFileSync(join(ROOT, '.gitignore'), 'utf8')
  assert.ok(gi.split('\n').map(l => l.trim()).includes('web/dist/'), '.gitignore has a web/dist/ line')
  assert.doesNotMatch(gi, /only prebuilt web\/dist\/ is committed/)
  const dir = makeTempRoot('ic-k92-gi-')
  try {
    execFileSync('git', ['init', '-q', dir])
    copyFileSync(join(ROOT, '.gitignore'), join(dir, '.gitignore'))
    const ignored = p => spawnSync('git', ['-C', dir, 'check-ignore', '-q', '--no-index', p]).status === 0
    assert.equal(ignored('web/dist/app.js'), true)
    assert.equal(ignored('web/dist/index.html'), true)
    assert.equal(ignored('frontend/node_modules/esbuild/package.json'), true)
    assert.equal(ignored('web/logo.svg'), false)
    assert.equal(ignored('frontend/src/App.jsx'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#92 package.json: pretest runs ensure-web-dist quietly; root deps stay empty', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.scripts.pretest, 'node scripts/ensure-web-dist.mjs --quiet')
  assert.equal(pkg.dependencies, undefined)
  assert.equal(pkg.devDependencies, undefined)
})

test('#92 CI installs frontend deps and builds before npm test', () => {
  const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')
  assert.doesNotMatch(ci, /prebuilt web\/dist\/ is committed/)
  const iInstall = ci.indexOf('npm ci --prefix frontend')
  const iBuild = ci.indexOf('node frontend/build.mjs')
  const iTest = ci.indexOf('run: npm test')
  assert.ok(iInstall > 0 && iBuild > iInstall && iTest > iBuild, 'install → build → test order')
  assert.match(ci, /node: \['22\.13', '22'\]/)
  assert.match(ci, /runs-on: \$\{\{ matrix\.os \}\}/)
  assert.match(ci, /os: \[ubuntu-latest\]/)
  assert.doesNotMatch(ci, /windows|core\.autocrlf/i)
  assert.match(ci, /^    timeout-minutes: 15$/m)
  const iSyntax = ci.indexOf('run: node --check main.mjs')
  assert.ok(iSyntax > 0 && iSyntax < iInstall)
})

// ── 2. 新鲜度判定（纯函数） ────────────────────────────────────────────────────────────────────────────────
test('#92 freshness: missing / fresh / stale per input class, equal mtime counts as fresh', async () => {
  const { checkWebDistFreshness } = await loadEnsure()
  const missing = makeRepo({ dist: false })
  try {
    const r = checkWebDistFreshness({ repoRoot: missing.root })
    assert.equal(r.status, 'missing')
    assert.deepEqual(r.missing, ['index.html', 'app.js', 'app.css'])
  } finally { missing.cleanup() }

  for (const rel of ['frontend/src/lib/x.js', 'frontend/build.mjs', 'frontend/package.json', 'frontend/package-lock.json', 'src/shared/s.mjs']) {
    const repo = makeRepo()
    try {
      assert.equal(checkWebDistFreshness({ repoRoot: repo.root }).status, 'fresh')
      const later = new Date(T_NEW.getTime() + 1000)
      utimesSync(join(repo.root, rel), later, later)
      const r = checkWebDistFreshness({ repoRoot: repo.root })
      assert.equal(r.status, 'stale', `${rel} newer than dist must be stale`)
      assert.deepEqual(r.newerSources, [normalize(rel)])
      // equal mtime is fresh (>=)
      utimesSync(join(repo.root, rel), T_NEW, T_NEW)
      assert.equal(checkWebDistFreshness({ repoRoot: repo.root }).status, 'fresh')
    } finally { repo.cleanup() }
  }
})

test('#92 freshness: the OLDEST artifact decides; an empty artifact counts as missing', async () => {
  const { checkWebDistFreshness } = await loadEnsure()
  const repo = makeRepo()
  try {
    const between = new Date((T_OLD.getTime() + T_NEW.getTime()) / 2)
    utimesSync(join(repo.root, 'frontend/src/App.jsx'), between, between)
    utimesSync(join(repo.root, 'web/dist/app.css'), T_OLD, T_OLD)
    assert.equal(checkWebDistFreshness({ repoRoot: repo.root }).status, 'stale')
    writeFileSync(join(repo.root, 'web/dist/app.js'), '')
    const r = checkWebDistFreshness({ repoRoot: repo.root })
    assert.equal(r.status, 'missing')
    assert.deepEqual(r.missing, ['app.js'])
  } finally { repo.cleanup() }
})

// ── 3. ensureWebDist：新鲜不 spawn、落后用 execPath 构建、失败 fail-closed、跳过开关 ──────────────────────────
test('#92 ensure: fresh → returns immediately with zero spawns', async () => {
  const { ensureWebDist } = await loadEnsure()
  const repo = makeRepo()
  try {
    let calls = 0
    const { log, lines } = silentLog()
    const r = ensureWebDist({ repoRoot: repo.root, log, spawn: () => { calls++; return { status: 0 } } })
    assert.equal(r.action, 'fresh')
    assert.equal(r.spawned, 0)
    assert.equal(calls, 0)
    assert.match(lines.info.join('\n'), /fresh: \d+ inputs checked in [\d.]+ ms, spawned=0/)
  } finally { repo.cleanup() }
})

test('#92 ensure: stale → spawns process.execPath frontend/build.mjs once and logs the duration', async () => {
  const { ensureWebDist } = await loadEnsure()
  const repo = makeRepo()
  try {
    const later = new Date(T_NEW.getTime() + 5000)
    utimesSync(join(repo.root, 'frontend/src/App.jsx'), later, later)
    const seen = []
    const { log, lines } = silentLog()
    const r = ensureWebDist({
      repoRoot: repo.root,
      log,
      spawn: (cmd, args, opts) => {
        seen.push({ cmd, args, cwd: opts.cwd })
        const now = new Date(later.getTime() + 1000)
        for (const f of ['index.html', 'app.js', 'app.css']) utimesSync(join(repo.root, 'web/dist', f), now, now)
        return { status: 0, stdout: '[build:web] built\n', stderr: '' }
      },
    })
    assert.equal(r.action, 'built')
    assert.equal(r.spawned, 1)
    assert.deepEqual(seen, [{ cmd: process.execPath, args: [join(repo.root, 'frontend', 'build.mjs')], cwd: repo.root }])
    assert.ok(lines.info[0].startsWith(`[web-dist] stale: older than ${join('frontend', 'src', 'App.jsx')} (check `), lines.info[0])
    assert.match(lines.info.join('\n'), /rebuilt in [\d.]+ ms/)
  } finally { repo.cleanup() }
})

test('#92 ensure: build exits 0 but artifacts still missing → failed (fail-closed)', async () => {
  const { ensureWebDist } = await loadEnsure()
  const repo = makeRepo({ dist: false })
  try {
    const { log } = silentLog()
    const r = ensureWebDist({ repoRoot: repo.root, log, spawn: () => ({ status: 0, stdout: '', stderr: '' }) })
    assert.equal(r.action, 'failed')
  } finally { repo.cleanup() }
})

test('#92 ensure: real build with no frontend/node_modules and no dist → failed, help names npm ci --prefix frontend; CLI exits 1', async () => {
  const { ensureWebDist } = await loadEnsure()
  const repo = makeRepo({ dist: false })
  try {
    // the real build script, in a tree without node_modules: `import 'esbuild'` cannot resolve
    copyFileSync(join(ROOT, 'frontend/build.mjs'), join(repo.root, 'frontend/build.mjs'))
    const { log, lines } = silentLog()
    const r = ensureWebDist({ repoRoot: repo.root, log })
    assert.equal(r.action, 'failed')
    assert.notEqual(r.exitCode, 0)
    const err = lines.error.join('\n')
    assert.match(err, /前端产物构建失败/)
    assert.match(err, /npm ci --prefix frontend/)
    assert.ok(err.includes(`${process.execPath} ${join(repo.root, 'frontend', 'build.mjs')}`), 'prints the exact command')
    assert.match(err, /esbuild/)
    assert.equal(existsSync(join(repo.root, 'web/dist/app.js')), false)

    // CLI wrapper: copy the script into the temp repo so REPO_ROOT resolves there
    mkdirSync(join(repo.root, 'scripts'), { recursive: true })
    copyFileSync(fileURLToPath(ENSURE_URL), join(repo.root, 'scripts/ensure-web-dist.mjs'))
    const cli = spawnSync(process.execPath, [join(repo.root, 'scripts/ensure-web-dist.mjs'), '--quiet'], { encoding: 'utf8', env: { ...process.env, INFINITE_CODE_SKIP_WEB_BUILD: '' } })
    assert.equal(cli.status, 1)
    assert.match(cli.stderr, /npm ci --prefix frontend/)
  } finally { repo.cleanup() }
})

test('#92 ensure: skip switch never spawns and warns when artifacts are missing', async () => {
  const { ensureWebDist, shouldSkip } = await loadEnsure()
  assert.equal(shouldSkip(['--no-build-web'], {}), true)
  assert.equal(shouldSkip([], { INFINITE_CODE_SKIP_WEB_BUILD: '1' }), true)
  assert.equal(shouldSkip([], { INFINITE_CODE_SKIP_WEB_BUILD: '0' }), false)
  assert.equal(shouldSkip(['--no-engine'], {}), false)
  const repo = makeRepo({ dist: false })
  try {
    let calls = 0
    const { log, lines } = silentLog()
    const r = ensureWebDist({ repoRoot: repo.root, log, skip: true, spawn: () => { calls++; return { status: 0 } } })
    assert.equal(r.action, 'skipped')
    assert.equal(calls, 0)
    assert.match(lines.warn.join('\n'), /build skipped .* web\/dist is missing/)
  } finally { repo.cleanup() }
})

test('#92 main.mjs: ensure runs before any listen and only outside one-shot modes', () => {
  const src = readFileSync(join(ROOT, 'main.mjs'), 'utf8')
  const iEnsure = src.indexOf('ensureWebDist(')
  assert.ok(iEnsure > 0)
  assert.ok(iEnsure < src.indexOf('bridge.listen('), 'before the MCP bridge listens')
  assert.ok(iEnsure < src.indexOf('http.listen('), 'before the HTTP server listens')
  const guard = src.lastIndexOf('if (!isRpcMode) {', iEnsure)
  assert.ok(guard > 0 && iEnsure - guard < 200, 'guarded by !isRpcMode')
  assert.ok(src.indexOf("if (webDist.action === 'failed') await flushAndExit(1)") > iEnsure, 'fail-closed exit')
  // --init / --doctor / --set-password return earlier (process.exit before the ensure block)
  for (const flag of ['if (args.doctor === true)', 'if (args.init === true)', "if (args['set-password'] !== undefined"]) {
    const i = src.indexOf(flag)
    assert.ok(i > 0 && i < iEnsure, `${flag} handled before the build step`)
  }
})

// ── 4. doctor ───────────────────────────────────────────────────────────────────────────────────────────────
test('#92 doctor: stale bundle → warn with npm run build:web; missing stays fail; fresh passes', async () => {
  const { checkWebBundle, runDoctor } = await import('../src/doctor.mjs')
  const repo = makeRepo()
  try {
    const dist = join(repo.root, 'web/dist')
    assert.equal(checkWebBundle(dist, { sourceRoot: repo.root }).status, 'pass')
    const later = new Date(T_NEW.getTime() + 1000)
    utimesSync(join(repo.root, 'frontend/src/App.jsx'), later, later)
    const stale = checkWebBundle(dist, { sourceRoot: repo.root })
    assert.equal(stale.status, 'warn')
    assert.match(stale.summary, /落后于源码/)
    assert.match(stale.summary, /npm run build:web/)
    assert.deepEqual(stale.details.newerSources, [normalize('frontend/src/App.jsx')])
    const report = await runDoctor({ webDistDir: dist, webSourceRoot: repo.root, dataDir: join(repo.root, 'data'), workspace: join(repo.root, 'ws') })
    assert.equal(report.checks.find(c => c.id === 'web-bundle').status, 'warn')
    rmSync(join(dist, 'app.css'))
    const missing = checkWebBundle(dist, { sourceRoot: repo.root })
    assert.equal(missing.status, 'fail')
    assert.match(missing.fix, /npm run build:web/)
  } finally { repo.cleanup() }
})
