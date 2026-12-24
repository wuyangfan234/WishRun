// @tier integration @area engine ops
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join, win32 } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { createAcpClient } from '../src/acp/client.mjs'
import { credentialCandidates } from '../src/core/credential-paths.mjs'
import { runDeterministicTestGate } from '../src/core/gate-runner.mjs'
import { isPathWithinRoot } from '../src/core/git-engine.mjs'
import { findExecutable } from '../src/doctor.mjs'
import { resolveMcpCommand } from '../src/harness/acp/adapter.mjs'
import { cliInvocation, killTree, pathDirs } from '../src/harness/cli-process.mjs'
import { authFingerprintFor, hermesDefaultRoot, resolveNativeBinary, windowsLaunchCommand } from '../src/harness/detect-specs.mjs'
import { probeHarnessCatalog } from '../src/harness/model-discovery.mjs'
import { createStreamJsonAdapter } from '../src/harness/stream-json/adapter.mjs'
import { localRequestPath, resolveSafeLocalFile } from '../src/local-files.mjs'
import { tempDir } from './helpers/temp-dir.mjs'
import { listsWorktree } from './helpers/git-worktree.mjs'

const platform = 'win32'
// A directory whose path contains a space (quoting / 8.3 names). #150: the registered root keeps an owned mkdtemp
// name; the space lives one level down.
function spaced(root) {
  const dir = join(root, 'ic win83')
  mkdirSync(dir)
  return dir
}
function scratch(t) {
  return spaced(tempDir(t, 'ic-win83-').root)
}

test('Windows PATH and PATHEXT select the same launcher for doctor, detection and stdio MCP', t => {
  const dir = scratch(t)
  const env = { Path: ';"' + dir + '";', PATHEXT: '.PS1;.CMD;.EXE;.BAT' }
  const cli = join(dir, 'engine')
  for (const ext of ['', '.ps1', '.cmd', '.exe']) writeFileSync(cli + ext, '')
  assert.deepEqual(pathDirs({ Path: 'C:\\bin;"D:\\app dir";' }, platform), ['C:\\bin', 'D:\\app dir'])
  assert.equal(findExecutable('engine', env, platform), cli + '.cmd')
  assert.equal(findExecutable(cli, { ...env, PATHEXT: '.EXE;.CMD' }, platform), cli + '.exe')
  assert.equal(resolveNativeBinary({ launch: { command: 'engine' } }, { env, platform }).path, cli + '.cmd')
  assert.equal(resolveMcpCommand('engine', { platform, PATH: env.Path, PATHEXT: env.PATHEXT }), cli + '.cmd')
  assert.equal(findExecutable('engine', { PATH: '' }, platform), null)
  assert.throws(() => cliInvocation('engine', [], { cwd: dir, env: { PATH: '' } }, platform), /ENOENT/)
  const args = ['a "b"', 'x & y', '%PATH%', '首行\n下一行']
  const [file, argv, opts] = cliInvocation('engine.exe', args, { env }, platform)
  assert.equal(file, cli + '.exe')
  assert.deepEqual(argv, args)
  assert.equal(opts.shell, false)
})

function npmShim(dir, name, target) {
  const file = join(dir, name + '.cmd')
  writeFileSync(file, '@ECHO OFF\r\nSET "_prog=node"\r\n"%_prog%"  "%dp0%\\' + target + '" %*\r\n')
  return file
}

test('npm shim executes its JS target with literal argv, including JSON and multiline input', t => {
  const dir = scratch(t)
  mkdirSync(join(dir, 'node_modules', 'demo'), { recursive: true })
  const js = join(dir, 'node_modules', 'demo', 'main.cjs')
  writeFileSync(js, 'console.log(JSON.stringify(process.argv.slice(2)))')
  npmShim(dir, 'demo', 'node_modules\\demo\\main.cjs')
  const args = ['{"v":"&|<>()%PATH%"}', '首行\n"引号" ^! \\', '']
  const [file, argv, opts] = cliInvocation('demo', args, { env: { Path: dir } }, platform)
  assert.equal(file, process.execPath)
  assert.equal(argv[0], js)
  assert.deepEqual(JSON.parse(execFileSync(file, argv, opts)), args)
})

test('bundled npx.cmd runs the local npm CLI entry without reinterpreting package arguments', t => {
  const dir = scratch(t)
  const npmBin = join(dir, 'node_modules', 'npm', 'bin')
  mkdirSync(npmBin, { recursive: true })
  const js = join(npmBin, 'npx-cli.js')
  writeFileSync(js, 'console.log(JSON.stringify(process.argv.slice(2)))')
  writeFileSync(join(dir, 'npx.cmd'), '@ECHO OFF\r\n"%NODE_EXE%" "%NPX_CLI_JS%" %*\r\n')
  const args = ['-y', '@example/cli@1.0.0', 'A & B']
  const [file, argv, opts] = cliInvocation('npx', args, { env: { PATH: dir } }, platform)
  assert.equal(file, process.execPath)
  assert.equal(argv[0], js)
  assert.deepEqual(JSON.parse(execFileSync(file, argv, opts)), args)
})

test('generic .cmd and .bat allow simple quoted arguments and fail closed on expansion or control syntax', t => {
  const dir = scratch(t)
  for (const ext of ['.cmd', '.bat']) {
    const file = join(dir, 'probe' + ext)
    writeFileSync(file, '@echo %~1\r\n')
    const invoke = args => cliInvocation(file, args, {}, platform)
    const [command, argv, options] = invoke(['two words'])
    assert.equal(win32.basename(command), 'cmd.exe')
    assert.deepEqual(argv, ['/d', '/v:off', '/s', '/c', '""' + file + '" "two words""'])
    assert.equal(options.windowsVerbatimArguments, true)
    assert.equal(options.shell, false)
    assert.throws(() => invoke(['x'.repeat(8200)]), /参数过长/)
    for (const arg of ['x" & echo x', 'a|b', '%PATH%', 'a!b', 'a^b', '(x)', 'x>y', 'a\nb', 'a\rb']) {
      assert.throws(() => invoke([arg]), /无法安全传递/)
    }
    if (process.platform === 'win32') assert.equal(execFileSync(command, argv, options).toString().trim(), 'two words')
  }
})

test('Windows credential candidates honour redirected AppData, home overrides and metadata changes', t => {
  const opts = { platform, env: { LOCALAPPDATA: 'D:\\Local', APPDATA: 'E:\\Roaming' }, home: 'C:\\Users\\example' }
  assert.equal(hermesDefaultRoot(opts), 'D:\\Local\\hermes')
  assert.ok(credentialCandidates('kimi-config', opts).includes('E:\\Roaming\\kimi\\config.toml'))
  // #133 Hermes candidates are the selected profile's files only; these drives do not exist here, so the selection
  // is unknown and nothing else stands in for it.
  assert.deepEqual(credentialCandidates('hermes', opts), [])
  const selected = { ...opts, hermesProfile: { home: hermesDefaultRoot(opts), name: 'default' } }
  assert.ok(credentialCandidates('hermes', selected).includes('D:\\Local\\hermes\\auth.json'))
  const home = scratch(t)
  const env = { HERMES_HOME: join(home, 'profile'), APPDATA: join(home, 'Roaming'), PATH: '' }
  const manifest = { id: 'hermes-acp' }
  const fingerprint = () => authFingerprintFor(manifest, { env, home, platform })
  const before = fingerprint()
  mkdirSync(env.HERMES_HOME)
  writeFileSync(join(env.HERMES_HOME, 'auth.json'), '{}')
  assert.notEqual(fingerprint(), before)
  const bin = join(env.APPDATA, 'npm')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'hermes.bat'), '')
  assert.equal(resolveNativeBinary(manifest, { env, home, platform }).path, join(bin, 'hermes.bat'))
  assert.equal(resolveNativeBinary(manifest, { env, home, platform, PATH: '' }).found, false)
  assert.equal(windowsLaunchCommand(manifest, 'hermes', env, platform), join(bin, 'hermes.bat'))
  const amp = { id: 'amp-cli', launch: { command: 'amp' } }
  const custom = join(home, 'custom.exe')
  writeFileSync(custom, '')
  env.INFINITE_CODE_AMP_BIN = custom
  assert.equal(windowsLaunchCommand(amp, 'amp', env, platform), custom)
  assert.equal(windowsLaunchCommand(amp, 'other', env, platform), 'other')
})

test('Windows local paths accept drive letters and reject namespaces, streams and device names', t => {
  assert.equal(localRequestPath('D:\\folder\\文件.md', platform), 'D:/folder/文件.md')
  assert.equal(localRequestPath('/D:/folder/file.md', platform), 'D:/folder/file.md')
  assert.equal(localRequestPath('..\\outside', platform), '../outside')
  for (const s of ['C:relative', 'D:\\file.txt:stream', '\\\\host\\share', '\\\\?\\C:\\x', 'a\\NUL.txt', 'x\\.env.']) {
    assert.equal(localRequestPath(s, platform), '', s)
  }
  const base = scratch(t)
  const project = join(base, 'repo')
  mkdirSync(project)
  assert.equal(isPathWithinRoot(join(base, 'repo-other'), project), false)
  const path = join(project, 'README')
  writeFileSync(path, 'hello')
  const doc = resolveSafeLocalFile({ rawPath: pathToFileURL(path).href, allowedRoots: [project] })
  try {
    assert.equal(doc.kind, 'text')
    assert.equal(doc.realPath, path)
  } finally { closeSync(doc.fd) }
})

test('Git for Windows registration matches an exact worktree field across separators and drive case', () => {
  const target = 'D:\\temp dir\\card-1'
  const other = 'worktree D:/temp dir/card-10\0HEAD abc\0branch refs/heads/card-1\0\0'
  assert.equal(listsWorktree(other, target, win32.relative), false)
  const listed = other + 'worktree d:/temp dir/card-1\0HEAD def\0prunable stale\0\0'
  assert.equal(listsWorktree(listed, target, win32.relative), true)
  assert.equal(listsWorktree(listed, 'E:\\temp dir\\card-1', win32.relative), false)
})

test('Windows fixture teardown drains handles before removing files and propagates lock failures', async () => {
  let cleanup
  const { root, defer } = tempDir({ after(fn) { cleanup = fn } }, 'ic-locks-')
  const file = join(root, 'open.sqlite')
  const fd = openSync(file, 'w')
  const order = []
  const busy = Object.assign(new Error('file in use'), { code: 'EBUSY' })
  defer(async () => {
    await new Promise(resolve => setImmediate(resolve))
    closeSync(fd)
    assert.ok(existsSync(file))
    order.push('database')
  })
  defer(() => { order.push('server'); throw busy })
  await assert.rejects(cleanup(), err => err === busy)
  assert.deepEqual(order, ['server', 'database'])
  assert.equal(existsSync(root), false)
})

test('Windows teardown uses taskkill on the live parent first, with direct kill only on failure', () => {
  const calls = []
  const child = { pid: 1234, exitCode: null, signalCode: null, kill: sig => calls.push(sig) }
  const run = (file, args, opts, callback) => {
    assert.equal(win32.basename(file), 'taskkill.exe')
    assert.deepEqual(args, ['/T', '/F', '/PID', '1234'])
    assert.equal(opts.windowsHide, true)
    assert.ok(opts.timeout > 0)
    calls.push('tree')
    callback(new Error('unavailable'))
  }
  killTree(child, 'SIGTERM', { platform, run: (_file, _args, _opts, done) => done(null) })
  assert.deepEqual(calls, [])
  killTree(child, 'SIGTERM', { platform, run })
  assert.deepEqual(calls, ['tree', 'SIGTERM'])
  child.exitCode = 0
  killTree(child, 'SIGKILL', { platform, run })
  assert.equal(calls.length, 2)
})

test('gate abort terminates a real child and grandchild and returns 130', async t => {
  const { root, defer } = tempDir(t, 'ic-win83-')
  const dir = spaced(root)
  writeFileSync(join(dir, '.node-version'), process.version)
  writeFileSync(join(dir, 'start.cjs'), [
    "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'])",
    "require('node:fs').writeFileSync('pids.tmp', JSON.stringify([process.pid, child.pid]))",
    "require('node:fs').renameSync('pids.tmp', 'pids')",
  ].join('\n'))
  const controller = new AbortController()
  // An empty Windows PATH forces the version resolver to supply node.exe without creating a symlink.
  const env = process.platform === 'win32' ? { ...process.env, PATH: '' } : process.env
  const gate = runDeterministicTestGate({ command: 'node start.cjs', cwd: dir, env, signal: controller.signal, timeoutMs: 15000 })
  defer(async () => {
    controller.abort()
    await gate
  })
  const file = join(dir, 'pids')
  for (let i = 0; i < 200 && !existsSync(file); i++) await delay(50)
  assert.ok(existsSync(file))
  const pids = JSON.parse(readFileSync(file, 'utf8'))
  controller.abort()
  const result = await gate
  assert.equal(result.aborted, true)
  assert.equal(result.exitCode, 130)
  for (const pid of pids) {
    const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
    for (let i = 0; i < 60 && alive(); i++) await delay(50)
    assert.equal(alive(), false, 'orphaned PID ' + pid)
  }
})

// Use the same simulators on each OS. On Windows resolve the bare command through its npm .cmd.
test('ACP, stream-json and discovery launch the simulator from a directory with spaces', async t => {
  const dir = scratch(t)
  const env = { PATH: dir }
  function fixture(name, script) {
    const file = join(dir, script)
    copyFileSync(new URL('./fixtures/' + script, import.meta.url), file)
    if (process.platform !== 'win32') return { command: process.execPath, args: [file] }
    npmShim(dir, name, script)
    return { command: name, args: [] }
  }
  const acp = fixture('acp-demo', 'fake-acp-agent.mjs')
  const client = createAcpClient({ ...acp, env, cwd: dir, inheritEnv: false })
  try {
    await client.start()
    assert.equal((await client.initialize()).agentInfo.name, 'fake-acp')
  } finally { await client.dispose() }
  const catalog = await probeHarnessCatalog({ id: 'demo-acp', launch: acp }, {
    manual: true,
    env: { ...env, FAKE_ACP_MODELS: JSON.stringify({ currentModelId: 'demo', availableModels: [{ modelId: 'demo' }] }) },
    cwd: dir, home: dir, timeoutMs: 5000,
  })
  assert.equal(catalog.state, 'available', catalog.reason)
  assert.equal(catalog.models[0].id, 'demo')

  const stream = fixture('stream-demo', 'stream-json-mock.mjs')
  const manifest = JSON.parse(readFileSync(new URL('../harnesses/amp-cli/harness.json', import.meta.url)))
  const log = join(dir, 'argv.json')
  manifest.launch = { command: stream.command, args: [...stream.args, '--scenario', 'echo', '--argv-file', log, '{{prompt}}'] }
  manifest._meta['infinite-code'].streamJson.versionArgs = [...stream.args, '--version']
  const version = await probeHarnessCatalog(manifest, { env, cwd: dir, home: dir })
  assert.equal(version.stage, 'version', version.reason)
  const adapter = createStreamJsonAdapter({ manifest, env, cwd: dir })
  try {
    await adapter.createSession({ sessionId: 'probe', cwd: dir })
    const prompt = '一行 "引号" & | < >\n下一行 %PATH% !'
    await adapter.prompt('probe', prompt)
    assert.equal(JSON.parse(readFileSync(log)).prompt, prompt)
  } finally { await adapter.dispose() }
})
