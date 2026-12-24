// @tier integration @area ops engine
// Tests for read-only environment diagnostics (`src/doctor.mjs` & `node main.mjs --doctor [--json]`).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { stubCli } from './helpers/spawn-env.mjs'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { STUDIO_PLUGINS_ROOT } from '../src/config.mjs'
import { formatDoctorReport, runDoctor } from '../src/doctor.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url))
const MAIN_MJS = join(REPO_ROOT, 'main.mjs')

function makeTempWorkspace() {
  const root = makeTempRoot('infinite-code-doctor-')
  const cleanup = () => rmSync(root, { recursive: true, force: true })
  return { root, cleanup }
}

function createWebDistBundle(root, {
  indexHtml = '<!doctype html><html><body><div id="root"></div></body></html>\n',
  appJs = 'console.log("infinite-code")\n',
  appCss = 'body { margin: 0; }\n',
} = {}) {
  const distDir = join(root, 'web-dist')
  mkdirSync(distDir, { recursive: true })
  if (indexHtml !== null) writeFileSync(join(distDir, 'index.html'), indexHtml)
  if (appJs !== null) writeFileSync(join(distDir, 'app.js'), appJs)
  if (appCss !== null) writeFileSync(join(distDir, 'app.css'), appCss)
  return distDir
}

function makeHealthyOpts(root, overrides = {}) {
  const webDistDir = createWebDistBundle(root)
  const studioRoot = join(root, 'studio-plugins')
  mkdirSync(studioRoot, { recursive: true })
  const dataDir = join(root, 'isolated-data')
  const workspace = join(root, 'isolated-workspace')
  return {
    nodeVersion: '22.23.2',
    webDistDir,
    dataDir,
    workspace,
    studioPluginsRoot: studioRoot,
    env: { PATH: '/usr/bin:/bin' },
    which: cmd => `/mock/bin/${cmd}`,
    ...overrides,
  }
}

function runCli(args, env = process.env) {
  return new Promise(resolvePromise => {
    execFile(process.execPath, [MAIN_MJS, ...args], { cwd: REPO_ROOT, env, timeout: 30000 }, (error, stdout, stderr) => {
      resolvePromise({
        exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      })
    })
  })
}

const byId = (report, id) => report.checks.find(c => c.id === id)

test('doctor: healthy environment passes all checks and stays strictly read-only', async () => {
  const { root, cleanup } = makeTempWorkspace()
  try {
    const opts = makeHealthyOpts(root)
    const report = await runDoctor(opts)

    assert.equal(report.ok, true)
    assert.equal(report.exitCode, 0)
    assert.equal(report.readOnly, true)
    assert.equal(report.summary.fail, 0)
    assert.equal(report.summary.warn, 0)
    assert.equal(report.summary.pass, 5)
    assert.equal(byId(report, 'node')?.status, 'pass')
    assert.equal(byId(report, 'web-bundle')?.status, 'pass')
    assert.equal(byId(report, 'data-dir')?.status, 'pass')
    assert.equal(byId(report, 'hermes-mcp-isolation'), undefined)
    assert.equal(byId(report, 'harness-registry')?.status, 'pass')
    assert.equal(byId(report, 'harness-cli')?.status, 'pass')

    // Strictly read-only: non-existent dataDir and workspace must not be created.
    assert.equal(existsSync(opts.dataDir), false, 'doctor must not create dataDir')
    assert.equal(existsSync(opts.workspace), false, 'doctor must not create workspace')

    const text = formatDoctorReport(report)
    assert.match(text.split('\n', 1)[0], /^WishRun v\S+ 环境诊断/, '#81 report title uses the display brand')
    assert.match(text, /\[PASS\] Node\.js 运行时版本/)
    assert.match(text, /\[PASS\] 前端构建产物 \(web\/dist\)/)
    assert.match(text, /汇总: PASS/)
    assert.match(text, /codex-acp/)
    assert.match(text, /claude-acp/)
  } finally {
    cleanup()
  }
})

test('doctor: fails when Node version is below 22.13.0', async () => {
  const { root, cleanup } = makeTempWorkspace()
  try {
    const report = await runDoctor(makeHealthyOpts(root, { nodeVersion: '22.12.9' }))
    assert.equal(report.ok, false)
    assert.equal(report.exitCode, 1)
    assert.equal(byId(report, 'node')?.status, 'fail')
    assert.match(byId(report, 'node')?.fix || '', /22\.13\.0/)
  } finally {
    cleanup()
  }
})

test('doctor: fails on missing web/dist directory, missing artifact, or empty artifact with npm run build:web hint', async () => {
  const { root, cleanup } = makeTempWorkspace()
  try {
    const base = makeHealthyOpts(root)

    // 1. Missing webDistDir
    const rMissing = await runDoctor({ ...base, webDistDir: join(root, 'no-such-dist') })
    assert.equal(rMissing.ok, false)
    assert.equal(rMissing.exitCode, 1)
    assert.equal(byId(rMissing, 'web-bundle')?.status, 'fail')
    assert.match(byId(rMissing, 'web-bundle')?.fix || '', /npm run build:web/)

    // 2. Missing app.js
    const partialRoot = join(root, 'partial')
    mkdirSync(partialRoot, { recursive: true })
    const partialDist = createWebDistBundle(partialRoot, { appJs: null })
    const rPartial = await runDoctor({ ...base, webDistDir: partialDist })
    assert.equal(rPartial.ok, false)
    assert.equal(rPartial.exitCode, 1)
    assert.equal(byId(rPartial, 'web-bundle')?.status, 'fail')
    assert.match(byId(rPartial, 'web-bundle')?.summary || '', /app\.js/)
    assert.match(byId(rPartial, 'web-bundle')?.fix || '', /npm run build:web/)

    // 3. Empty app.css
    const emptyRoot = join(root, 'empty-file')
    mkdirSync(emptyRoot, { recursive: true })
    const emptyDist = createWebDistBundle(emptyRoot, { appCss: '' })
    const rEmpty = await runDoctor({ ...base, webDistDir: emptyDist })
    assert.equal(rEmpty.ok, false)
    assert.equal(rEmpty.exitCode, 1)
    assert.equal(byId(rEmpty, 'web-bundle')?.status, 'fail')
    assert.match(byId(rEmpty, 'web-bundle')?.summary || '', /空文件：app\.css/)
  } finally {
    cleanup()
  }
})

test('doctor: fails when dataDir is inside Studio plugins root (direct or via symlink)', async () => {
  const { root, cleanup } = makeTempWorkspace()
  try {
    const base = makeHealthyOpts(root)
    const insideStudio = join(base.studioPluginsRoot, 'global', 'plugin-data', 'protected')
    const rDirect = await runDoctor({ ...base, dataDir: insideStudio })
    assert.equal(rDirect.ok, false)
    assert.equal(rDirect.exitCode, 1)
    assert.equal(byId(rDirect, 'data-dir')?.status, 'fail')
    assert.match(byId(rDirect, 'data-dir')?.fix || '', /INFINITE_CODE_DATA_DIR/)
    assert.match(byId(rDirect, 'data-dir')?.fix || '', /infinite-code\.sqlite/)

    const linkPath = join(root, 'sneaky-link')
    symlinkSync(base.studioPluginsRoot, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    const rSymlink = await runDoctor({ ...base, dataDir: join(linkPath, 'protected') })
    assert.equal(rSymlink.ok, false)
    assert.equal(rSymlink.exitCode, 1)
    assert.equal(byId(rSymlink, 'data-dir')?.status, 'fail')
  } finally {
    cleanup()
  }
})

test('doctor: checks harness registry and CLI/npx availability (default fail vs optional warn)', async () => {
  const { root, cleanup } = makeTempWorkspace()
  try {
    const base = makeHealthyOpts(root)

    // Unregistered harness → fail
    const rUnknown = await runDoctor({ ...base, harness: 'nonexistent-harness' })
    assert.equal(rUnknown.ok, false)
    assert.equal(rUnknown.exitCode, 1)
    assert.equal(byId(rUnknown, 'harness-registry')?.status, 'fail')

    // Missing default harness CLI (hermes) → fail
    const rNoDefaultCli = await runDoctor({
      ...base,
      which: cmd => (cmd === 'hermes' ? null : `/mock/bin/${cmd}`),
    })
    assert.equal(rNoDefaultCli.ok, false)
    assert.equal(rNoDefaultCli.exitCode, 1)
    assert.equal(byId(rNoDefaultCli, 'harness-cli')?.status, 'fail')
    assert.match(byId(rNoDefaultCli, 'harness-cli')?.fix || '', /INFINITE_CODE_HERMES_BIN/)

    // Missing optional npx while default hermes is present → warn (exit 0)
    const rNoNpx = await runDoctor({
      ...base,
      which: cmd => (cmd === 'npx' ? null : `/mock/bin/${cmd}`),
    })
    assert.equal(rNoNpx.ok, true)
    assert.equal(rNoNpx.exitCode, 0)
    assert.equal(byId(rNoNpx, 'harness-cli')?.status, 'warn')
    assert.match(byId(rNoNpx, 'harness-cli')?.summary || '', /codex-acp/)
  } finally {
    cleanup()
  }
})

test('CLI: node main.mjs --doctor --json returns exit 0 on valid env and exit 1 on failures', async () => {
  const { root, cleanup } = makeTempWorkspace()
  try {
    const emptyHermes = join(root, 'empty-hermes')
    mkdirSync(emptyHermes, { recursive: true })
    const fakeBin = join(root, 'bin')
    mkdirSync(fakeBin, { recursive: true })
    const fakeHermes = stubCli(fakeBin, 'hermes')
    stubCli(fakeBin, 'npx')

    const freshDataDir = join(root, 'fresh-data-dir')
    const freshWorkspace = join(root, 'fresh-workspace')
    const passEnv = {
      ...process.env,
      HERMES_HOME: emptyHermes,
      INFINITE_CODE_HERMES_BIN: fakeHermes,
      PATH: `${fakeBin}${delimiter}${process.env.PATH || ''}`,
    }

    // 1. All checks pass even without profiles/infinite-code → exit 0, pure JSON on stdout, zero side effects on disk
    const okRes = await runCli([
      '--doctor',
      '--json',
      '--data-dir', freshDataDir,
      '--workspace', freshWorkspace,
    ], passEnv)
    assert.equal(okRes.exitCode, 0, `expected exit 0, stderr=${okRes.stderr}\nstdout=${okRes.stdout}`)
    assert.equal(okRes.stderr, '', 'expected zero stderr noise on --doctor --json')
    const okJson = JSON.parse(okRes.stdout)
    assert.equal(okJson.ok, true)
    assert.equal(okJson.exitCode, 0)
    assert.equal(okJson.summary.fail, 0)
    assert.equal(byId(okJson, 'hermes-mcp-isolation'), undefined)
    assert.equal(byId(okJson, 'web-bundle')?.status, 'pass')
    assert.equal(existsSync(freshDataDir), false, 'CLI --doctor must not create dataDir')
    assert.equal(existsSync(freshWorkspace), false, 'CLI --doctor must not create workspace')

    // 2. Studio dataDir guard fails → exit 1
    const studioRes = await runCli([
      '--doctor',
      '--json',
      '--data-dir', join(STUDIO_PLUGINS_ROOT, 'global', 'plugin-data', 'protected'),
    ], passEnv)
    assert.equal(studioRes.exitCode, 1)
    const studioJson = JSON.parse(studioRes.stdout)
    assert.equal(studioJson.ok, false)
    assert.equal(byId(studioJson, 'data-dir')?.status, 'fail')

    // 3. Unregistered default harness → exit 1
    const failRes = await runCli([
      '--doctor',
      '--json',
      '--data-dir', freshDataDir,
      '--harness', 'nonexistent-harness',
    ], passEnv)
    assert.equal(failRes.exitCode, 1)
    const failJson = JSON.parse(failRes.stdout)
    assert.equal(failJson.ok, false)
    assert.equal(byId(failJson, 'harness-registry')?.status, 'fail')
    assert.equal(existsSync(freshDataDir), false)
  } finally {
    cleanup()
  }
})
