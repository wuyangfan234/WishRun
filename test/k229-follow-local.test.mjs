// @tier integration @area engine
// #229 ACP engines follow the CLI installed on this host: after a local upgrade no new ACP call runs on the replaced
// version, the replaced process only finishes what is already on its wire, and a new version that cannot start is
// reported with its own reason instead of being papered over by the old one.
//
// Real processes throughout: every "installation" is an executable launcher that starts test/fixtures/fake-acp-agent.mjs
// reporting its version, so a pid and a version are observed for every answer.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createFollowingAcpAdapter, INSTALL_MISSING_GRACE_MS } from '../src/harness/acp/follow.mjs'
import { clearCliVersionCache } from '../src/harness/cli-version.mjs'
import { forwardingTarget, installIdentity } from '../src/harness/install-identity.mjs'
import { followLocalEnabled, resolveHarnessLaunch } from '../src/harness/launch-resolver.mjs'
import { FOLLOW_COMPANION_KEYS, FOLLOW_KEYS, validateHarnessManifest } from '../src/harness/manifest.mjs'
import { createHarnessDiscoveryService } from '../src/harness/model-discovery.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { harnessStatus } from '../src/harness/status.mjs'
import { createStreamJsonAdapter } from '../src/harness/stream-json/adapter.mjs'
import { harnessAdapterLabel, harnessFollowDisabled, harnessFollowNotes, harnessRunningTitle, harnessVersionLabel } from '../frontend/src/lib/harness-matrix.js'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'
import { createFileGate, waitUntil } from './helpers/deterministic.mjs'
import { dropCliOverrides } from './helpers/spawn-env.mjs'

dropCliOverrides()

const AGENT = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const posix = process.platform !== 'win32'
const registry = createHarnessRegistry({ log: {} })
const ACP = registry.list().filter(m => (m._meta['infinite-code'].protocol || 'acp') === 'acp')

const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const until = (check, what, ms = 10_000) => waitUntil(check, { timeoutMs: ms, intervalMs: 20, label: what })

// One temp root per test: bin/ (what PATH resolves), a wire log shared by every fake process, and the logger lines.
function sandbox(t) {
  const dir = makeTempRoot('ic-k229-')
  const bin = join(dir, 'bin')
  fs.mkdirSync(bin)
  const wire = join(dir, 'wire.jsonl')
  const lines = []
  const push = level => (message, data) => lines.push({ level, message: String(message), data })
  const log = { info: push('info'), warn: push('warn'), error: push('error'), debug() {} }
  const adapters = []
  t.after(async () => {
    for (const a of adapters) await a.dispose().catch(() => {})
    removeTempRoot(dir)
  })
  const frames = () => (fs.existsSync(wire) ? fs.readFileSync(wire, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [])
  return {
    dir, bin, wire, lines, log, frames,
    // What the fake process `pid` was asked, in order (requests and notifications of the kernel).
    asked: pid => frames().filter(f => f.pid === pid && f.method).map(f => f.method),
    adapter(manifest, env = {}, extra = {}) {
      const a = createAcpAdapter({
        manifest, cwd: dir, log, home: dir,
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, FAKE_ACP_LOG: wire, ...env },
        ...extra,
      })
      adapters.push(a)
      return a
    },
  }
}

// An installed CLI: a launcher starting the fake agent that reports `version`. Written as an installer does it, a
// new file renamed over the old one; a process started from the old file keeps running its own copy.
function installCli(path, version, env = {}) {
  const exports = Object.entries({ FAKE_ACP_VERSION: version, ...env }).map(([k, v]) => `export ${k}='${v}'`).join('\n')
  fs.mkdirSync(join(path, '..'), { recursive: true })
  fs.writeFileSync(`${path}.next`, `#!/bin/sh\n# version: ${version}\n${exports}\nexec "${process.execPath}" "${AGENT}" "$@"\n`, { mode: 0o755 })
  fs.renameSync(`${path}.next`, path)
  return path
}

// `npx -y <package>@<pin> …`: runs "the pinned package", the fake agent reporting the pin (or, for an ACP wrapper,
// the version of the CLI it was handed: FAKE_ACP_VERSION_ENV in the adapter's env).
function installNpx(bin) {
  fs.writeFileSync(join(bin, 'npx'), `#!/bin/sh\nshift\nspec="$1"\nshift\nFAKE_ACP_VERSION="pin-\${spec##*@}" exec "${process.execPath}" "${AGENT}" "$@"\n`, { mode: 0o755 })
}

// One turn: the answer text of the fake agent names the process and the version that produced it.
async function say(adapter, sessionId, text) {
  const chunks = []
  const off = adapter.onUpdate(e => { if (e.sessionId === sessionId && e.type === 'text.delta') chunks.push(e.text) })
  try {
    const result = await adapter.prompt(sessionId, text)
    const out = chunks.join('')
    return { ...result, text: out, pid: Number(/pid=(\d+)/.exec(out)?.[1] || 0), version: /v=(\S+)/.exec(out)?.[1] || '' }
  } finally { off() }
}

function withProcessEnv(t, vars) {
  const saved = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]))
  Object.assign(process.env, vars)
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })
}

// How each registered ACP harness gets "the version installed on this host" in these tests, mirroring its real
// source (harnesses/README.md, 本机版本跟随): the CLI itself, the CLI replacing an npx pin, or the CLI handed to a
// pinned ACP wrapper through its companion variable.
const SOURCES = {
  'hermes-acp': { kind: 'cli', bin: 'INFINITE_CODE_HERMES_BIN' },
  'kimi-acp': { kind: 'cli', bin: 'INFINITE_CODE_KIMI_BIN' },
  'devin-acp': { kind: 'cli', bin: 'INFINITE_CODE_DEVIN_BIN' },
  'grok-acp': { kind: 'cli', bin: 'INFINITE_CODE_GROK_BIN' },
  'antigravity-cli': { kind: 'cli', bin: 'INFINITE_CODE_ANTIGRAVITY_BIN' },
  'dsh-acp': { kind: 'cli-over-pin', bin: 'INFINITE_CODE_DSH_BIN' },
  'opencode-acp': { kind: 'cli-over-pin', bin: 'INFINITE_CODE_OPENCODE_BIN' },
  'qwen-acp': { kind: 'cli-over-pin', bin: 'INFINITE_CODE_QWEN_BIN' },
  'cline-acp': { kind: 'cli-over-pin', bin: 'INFINITE_CODE_CLINE_BIN' },
  'auggie-acp': { kind: 'cli-over-pin', bin: 'INFINITE_CODE_AUGGIE_BIN' },
  'claude-acp': { kind: 'companion', bin: 'INFINITE_CODE_CLAUDE_BIN', env: 'CLAUDE_CODE_EXECUTABLE' },
  'codex-acp': { kind: 'companion', bin: 'INFINITE_CODE_CODEX_BIN', env: 'CODEX_PATH' },
}

test('#229 every registered ACP harness has a local-version source in this matrix', () => {
  assert.deepEqual(ACP.map(m => m.id).sort(), Object.keys(SOURCES).sort())
  assert.equal(ACP.length, 12)
})

for (const manifest of ACP) {
  const source = SOURCES[manifest.id]
  test(`#229 ${manifest.id}: after a local upgrade the next call runs the new version and the old process is gone (${source?.kind})`, { skip: !posix }, async t => {
    const box = sandbox(t)
    const cli = join(box.dir, 'opt', manifest.id, 'cli')
    installCli(cli, '1.0.0')
    installNpx(box.bin)
    const env = { [source.bin]: cli, ...(source.kind === 'companion' ? { FAKE_ACP_VERSION_ENV: source.env } : {}) }
    // An explicit host companion path would take precedence over the fake CLI in this matrix.
    if (source.kind === 'companion') withProcessEnv(t, { [source.env]: '' })
    if (manifest.id === 'hermes-acp') withProcessEnv(t, { HERMES_HOME: join(box.dir, 'hermes-home'), [source.bin]: cli })
    const adapter = box.adapter(manifest, env)

    await adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
    const before = await say(adapter, 's', 'one')
    assert.equal(before.version, '1.0.0')
    assert.equal(before.pid, adapter.pid)
    const follow = adapter.followStatus()
    assert.equal(follow.source, source.kind === 'companion' ? 'pin' : 'local')
    if (source.kind === 'companion') assert.deepEqual([follow.companion.env, follow.companion.path], [source.env, cli])
    const askedBefore = box.asked(before.pid)

    // The user upgrades the CLI. Nothing tells the kernel: the next call must notice by itself.
    installCli(cli, '2.0.0')
    assert.equal(adapter.hasSession('s'), false, 'the session has no live context on the replaced install')
    await adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
    const after = await say(adapter, 's', 'two')
    assert.equal(after.version, '2.0.0')
    assert.notEqual(after.pid, before.pid)
    assert.equal(after.pid, adapter.pid)
    await until(() => !alive(before.pid), `the ${manifest.id} process of the replaced install to exit`)
    assert.deepEqual(box.asked(before.pid), askedBefore, 'nothing was sent to the replaced process after the upgrade')
    const status = adapter.followStatus()
    assert.equal(status.switches, 1)
    assert.equal(status.runningVersion, '2.0.0')
    assert.equal(status.preflight.state, 'ok')
    await until(() => adapter.followStatus().draining.length === 0, 'the replaced instance to be dropped')
  })
}

const kimi = registry.get('kimi-acp') // launch-only, no engine-specific behaviour in the adapter
const qwen = registry.get('qwen-acp') // npx pin a local CLI replaces
const claude = registry.get('claude-acp') // pinned ACP wrapper + companion CLI
const hermes = registry.get('hermes-acp') // gateway: turns outlive the process (#130)

test('#229 a turn in flight during the upgrade ends on the replaced process; concurrent and later calls run the new version', { skip: !posix }, async t => {
  const box = sandbox(t)
  const cli = installCli(join(box.dir, 'opt', 'kimi'), '1.0.0')
  const adapter = box.adapter(kimi, { INFINITE_CODE_KIMI_BIN: cli })
  const events = []
  adapter.onUpdate(e => events.push(e))
  const follows = []
  adapter.onFollow(s => follows.push(s))

  await adapter.createSession({ sessionId: 'long', cwd: box.dir, mcpServers: [] })
  await adapter.createSession({ sessionId: 'idle', cwd: box.dir, mcpServers: [] })
  const oldPid = adapter.pid
  // The long turn ends when this test lets it: nothing below depends on how fast the machine is.
  const turnGate = createFileGate(box.dir, 'turn')
  const slow = say(adapter, 'long', `${turnGate.promptTokens} report`)
  await turnGate.waitReady({ label: 'the long turn to reach the old process' })

  installCli(cli, '2.0.0')
  assert.equal(adapter.checkInstall(), true)
  assert.equal(adapter.checkInstall(), false, 'one switch per installation')
  // The long turn keeps its process; the idle session was handed over at once.
  assert.equal(adapter.hasSession('long'), true)
  assert.equal(adapter.hasSession('idle'), false)
  assert.deepEqual(adapter.followStatus().draining.map(d => [d.version, d.pid, d.sessions]), [['1.0.0', oldPid, 1]])

  // Several sessions start work while the old turn still runs: all of it lands on the new version.
  const opened = await Promise.all(['a', 'b', 'c'].map(id => adapter.createSession({ sessionId: id, cwd: box.dir, mcpServers: [] })))
  assert.equal(new Set(opened.map(s => s.sessionId)).size, 3)
  await adapter.createSession({ sessionId: 'idle', cwd: box.dir, mcpServers: [] })
  const answers = await Promise.all(['a', 'b', 'c', 'idle'].map(id => say(adapter, id, `hello ${id}`)))
  const newPid = adapter.pid
  assert.notEqual(newPid, oldPid)
  assert.deepEqual(answers.map(a => [a.version, a.pid]), Array(4).fill(['2.0.0', newPid]))
  assert.equal(alive(oldPid), true, 'the replaced process still runs its turn')
  assert.deepEqual(adapter.followStatus().draining.map(d => [d.version, d.pid, d.calls, d.sessions]), [['1.0.0', oldPid, 1, 1]])
  turnGate.release()

  // The late answer of the old turn reaches its caller, under its kernel session id.
  const late = await slow
  assert.deepEqual([late.stopReason, late.version, late.pid], ['end_turn', '1.0.0', oldPid])
  assert.ok(events.some(e => e.sessionId === 'long' && e.type === 'text.delta' && e.text.includes('v=1.0.0')))
  // Then nothing is on its wire: the process is stopped and the session continues on the new version.
  await until(() => !alive(oldPid), 'the replaced process to exit after its last turn')
  await until(() => adapter.followStatus().draining.length === 0, 'the replaced instance to be dropped')
  assert.equal(adapter.hasSession('long'), false)
  const restored = []
  const off = adapter.onUpdate(e => { if (e.sessionId === 'long' && e.type === 'status') restored.push(e.message) })
  await adapter.createSession({ sessionId: 'long', cwd: box.dir, mcpServers: [] })
  off()
  assert.deepEqual(restored, ['本机引擎已更新（1.0.0 → 2.0.0）; session restored'])
  const next = await say(adapter, 'long', 'again')
  assert.deepEqual([next.version, next.pid], ['2.0.0', newPid])
  // Exactly one process per installation was started, and the old one saw nothing after the switch but its own turn.
  assert.equal(new Set(box.frames().map(f => f.pid)).size, 2)
  assert.deepEqual(box.asked(oldPid), ['initialize', 'session/new', 'session/new', 'session/prompt'])
  assert.equal(adapter.followStatus().switches, 1)
  assert.ok(follows.some(s => s.switches === 1 && s.lastSwitch.from === '1.0.0'))
  assert.ok(box.lines.some(l => l.level === 'info' && /local install changed \(1\.0\.0 → /.test(l.message)))
})

test('#229 a call on a session whose turn still runs on the replaced process waits for that turn: the new version is not asked about the session before', { skip: !posix }, async t => {
  const box = sandbox(t)
  const cli = installCli(join(box.dir, 'opt', 'kimi'), '1.0.0')
  const adapter = box.adapter(kimi, { INFINITE_CODE_KIMI_BIN: cli })
  await adapter.createSession({ sessionId: 'long', cwd: box.dir, mcpServers: [] })
  const oldPid = adapter.pid
  const turnGate = createFileGate(box.dir, 'turn-wait')
  const slow = say(adapter, 'long', `${turnGate.promptTokens} report`)
  await turnGate.waitReady({ label: 'the long turn to reach the old process' })

  installCli(cli, '2.0.0')
  // The session is opened again while its turn is still on the old process.
  let reopened = false
  const again = adapter.createSession({ sessionId: 'long', cwd: box.dir, mcpServers: [] }).then(r => { reopened = true; return r })
  // Another session goes all the way through the new process meanwhile, so that one is up and answering.
  await adapter.createSession({ sessionId: 'other', cwd: box.dir, mcpServers: [] })
  const other = await say(adapter, 'other', 'hello')
  const newPid = other.pid
  assert.deepEqual([other.version, newPid !== oldPid], ['2.0.0', true])
  assert.equal(reopened, false, 'the call waits for the turn in flight')
  assert.deepEqual(box.asked(newPid), ['initialize', 'session/new', 'session/prompt'], 'nothing about the session the old process still works on')

  turnGate.release()
  const late = await slow
  assert.deepEqual([late.stopReason, late.version, late.pid], ['end_turn', '1.0.0', oldPid])
  await again
  assert.equal(reopened, true)
  const next = await say(adapter, 'long', 'again')
  assert.deepEqual([next.version, next.pid], ['2.0.0', newPid])
  assert.deepEqual(box.asked(oldPid), ['initialize', 'session/new', 'session/prompt'])
})

test('#229 a turn cancelled on the replaced process is confirmed there; the session then moves to the new version', { skip: !posix }, async t => {
  const box = sandbox(t)
  const cli = installCli(join(box.dir, 'opt', 'kimi'), '1.0.0')
  const adapter = box.adapter(kimi, { INFINITE_CODE_KIMI_BIN: cli })
  await adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
  const oldPid = adapter.pid
  const hanging = adapter.prompt('s', 'hang forever')
  await until(() => box.asked(oldPid).includes('session/prompt'), 'the turn to reach the old process')
  installCli(cli, '2.0.0')
  assert.equal(adapter.checkInstall(), true)
  // A prompt for the same session issued now waits for the old turn; cancelling reaches both.
  const queued = adapter.prompt('s', 'queued behind the old turn')
  await adapter.cancel('s')
  assert.equal((await hanging).stopReason, 'cancelled')
  assert.deepEqual(await queued, { stopReason: 'cancelled', usage: null })
  assert.notEqual(await adapter.waitForCancellation('s'), 'abandoned', 'the stop was confirmed by the reply of the turn itself')
  assert.equal(adapter.pendingCancellation('s'), null)
  assert.ok(box.asked(oldPid).includes('session/cancel'), 'the cancel went to the process that ran the turn')
  await until(() => !alive(oldPid), 'the replaced process to exit')
  await adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
  const next = await say(adapter, 's', 'after the stop')
  assert.equal(next.version, '2.0.0')
  assert.equal(box.asked(oldPid).filter(m => m === 'session/prompt').length, 1, 'the queued prompt never reached the old process')
  assert.equal(box.asked(next.pid).filter(m => m === 'session/prompt').length, 1, 'nor the new one: it was cancelled')
})

for (const [name, broken, state, reason] of [
  ['exits at start', { FAKE_ACP_EXIT_AT_START: '3' }, 'error', /exited|code=3|cannot start/],
  ['needs a login', { FAKE_ACP_INIT_ERROR: 'Authentication required: run `kimi login` first' }, 'needs-auth', /Authentication required: run `kimi login` first/],
  ['speaks another ACP protocol version', { FAKE_ACP_PROTOCOL_VERSION: '2' }, 'error', /ACP 协议版本 2.*只支持版本 1/],
]) {
  test(`#229 a new version that ${name} is reported with its reason; nothing falls back to the replaced version`, { skip: !posix }, async t => {
    const box = sandbox(t)
    const cli = installCli(join(box.dir, 'opt', 'kimi'), '1.0.0')
    const adapter = box.adapter(kimi, { INFINITE_CODE_KIMI_BIN: cli })
    await adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
    const good = await say(adapter, 's', 'one')
    assert.equal(adapter.health().state, 'available')

    installCli(cli, '2.0.0', broken)
    assert.equal(adapter.checkInstall(), true)
    // Preflight: the new install is started right away, and its failure is the harness state.
    const failed = await until(() => adapter.followStatus().preflight?.state === 'failed' && adapter.followStatus(), 'the preflight to fail')
    assert.match(failed.preflight.error, reason)
    assert.equal(adapter.health().state, state)
    assert.match(adapter.health().reason, reason)
    assert.equal(adapter.agentInfo, null)
    assert.deepEqual(adapter.models, [])
    await until(() => !alive(good.pid), 'the process of the replaced version to exit')
    // Calls fail with that reason. The replaced version answers nothing any more.
    const askedOld = box.asked(good.pid)
    await assert.rejects(adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] }), reason)
    await assert.rejects(adapter.createSession({ sessionId: 'fresh', cwd: box.dir, mcpServers: [] }), reason)
    assert.deepEqual(await adapter.detect(), { installed: false, version: '' })
    assert.deepEqual(box.asked(good.pid), askedOld)
    assert.ok(box.lines.some(l => l.level === 'warn' && /new install failed to start \(preflight\)/.test(l.message)))

    // The user fixes the installation: the next call runs it, without a kernel restart.
    installCli(cli, '2.0.1')
    await adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
    const fixed = await say(adapter, 's', 'two')
    assert.equal(fixed.version, '2.0.1')
    assert.equal(adapter.health().state, 'available')
    assert.equal(adapter.followStatus().switches, 2)
  })
}

// ── Session runtime on top of the follower: what a card / topic run sees ─────────────────────────────────────────

async function runtimeOn(t, box, adapter) {
  const { createSessionRuntime, TERMINAL_PLUGIN_EVENTS } = await import('../src/session-runtime.mjs')
  const dataDir = join(box.dir, 'runtime-data')
  fs.mkdirSync(dataDir, { recursive: true })
  const events = []
  const runtime = createSessionRuntime({
    dataDir, adapter, log: box.log,
    emitPluginEvent: (type, data) => events.push({ type, ...data }),
    mcpUrlFor: sid => `http://127.0.0.1:9/mcp/tok-${sid}`,
  })
  t.after(() => { try { runtime.close() } catch {} })
  const terminal = id => events.find(e => e.run_id === id && TERMINAL_PLUGIN_EVENTS.includes(e.type))
  const open = title => runtime.createSession({ title, cwd: box.dir })
  const transcript = id => runtime.messages(id, { limit: 500 }).messages.map(m => String(m.content || '')).join('\n')
  return { runtime, events, terminal, open, transcript }
}

// A launch-only harness with no engine-specific behaviour (the registered ones ask the agent for an HTTP MCP
// capability the fake does not advertise); `engine: 'hermes'` makes it a gateway whose turns outlive the process.
const plainManifest = (command, { engine, timeouts = {} } = {}) => ({
  id: engine === 'hermes' ? 'k229-gateway' : 'k229-plain', name: 'Plain', launch: { command, args: [] },
  _meta: { 'infinite-code': {
    protocol: 'acp', acpProtocolVersion: 1, ...(engine ? { engine } : {}), mcp: { transport: 'http', ignoreAdvertisedCapability: true },
    permission: 'allow', capabilities: { loadSession: true, resumeSession: true, usage: true, http_mcp: false }, timeouts,
  } },
})

test('#229 an instance replaced while it restarts its own process launches nothing more: the call moves to the new install', { skip: !posix }, async t => {
  const box = sandbox(t)
  const cli = installCli(join(box.dir, 'opt', 'plain'), '1.0.0')
  // The agent comes up without its MCP tools: after mcpListedMs the adapter stops the process, starts it again and
  // opens the session once more (K6-1 self-check). Here the first check stays open until the installation has been
  // replaced and then finds nothing; every later one finds the tools.
  const replaced = Promise.withResolvers()
  let checks = 0
  const opened = () => box.frames().filter(f => f.method === 'session/new')
  const adapter = box.adapter(plainManifest(cli), {}, { mcpListed: () => (++checks === 1 ? replaced.promise : true) })
  const mcpServers = [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:9/mcp/t' }]
  const opening = adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers })
  await until(() => checks === 1, 'the first self-check')
  const pid1 = adapter.pid
  // Replaced while that instance is still waiting for the listing: its own restart must not start anything.
  installCli(cli, '2.0.0')
  assert.equal(adapter.checkInstall(), true)
  replaced.resolve(false)
  await opening
  const pids = [...new Set(box.frames().map(f => f.pid))]
  assert.equal(pids.length, 2, `one process per installation, got ${pids.length}`)
  const pid2 = pids.find(p => p !== pid1)
  assert.deepEqual(box.asked(pid2).filter(m => m === 'initialize' || m === 'session/new'), ['initialize', 'session/new'])
  assert.equal(opened().filter(f => f.pid === pid1).length, 1, 'the replaced process was not asked for the session again')
  const answer = await say(adapter, 's', 'hello')
  assert.deepEqual([answer.version, answer.pid], ['2.0.0', pid2])
  await until(() => !alive(pid1), 'the replaced process to exit')
  await until(() => adapter.followStatus().draining.length === 0, 'the replaced instance to be dropped')
  // Its exit is logged as what it is: nothing will respawn there, and it is no warning.
  const exits = box.lines.filter(l => /process exited/.test(l.message))
  assert.deepEqual(exits.map(l => [l.level, /nothing respawns here/.test(l.message)]), [['info', true]])
})

test('#229 #130 a stop left unconfirmed on the replaced gateway process keeps its session reserved until acknowledged; other sessions run the new version', { skip: !posix }, async t => {
  const box = sandbox(t)
  const cli = installCli(join(box.dir, 'opt', 'gateway'), '1.0.0')
  const busy = join(box.dir, 'busy')
  const adapter = box.adapter(plainManifest(cli, { engine: 'hermes', timeouts: { cancelMs: 300 } }), { FAKE_ACP_BUSY_FILE: busy, FAKE_ACP_GATEWAY: '1', FAKE_ACP_IGNORE_CANCEL: 'always' })
  const rt = await runtimeOn(t, box, adapter)
  const held = rt.open('held')
  const hung = rt.runtime.run(held.id, 'hang here')
  await until(() => fs.existsSync(busy) && fs.readFileSync(busy, 'utf8'), 'the gateway turn to be admitted')
  const acpId = fs.readFileSync(busy, 'utf8').split(':')[0]
  const pid1 = adapter.pid

  installCli(cli, '2.0.0')
  assert.equal(adapter.checkInstall(), true)
  // The gateway never answers the cancel: after both graces the stop is unconfirmed, on the replaced process.
  await rt.runtime.stop(held.id)
  assert.equal(await rt.runtime.waitForStop(held.id), false)
  const status = rt.runtime.stopStatus(held.id)
  assert.deepEqual(status.held.map(h => h.acpSessionId), [acpId])
  assert.equal(status.acknowledgeable, true)
  assert.deepEqual(adapter.unconfirmedGatewayStops(), [{ kernelId: held.id, acpId }])
  await until(() => rt.terminal(hung.run_id), 'the stopped run to end')
  // The session stays reserved: no new turn for it, on either version.
  const refused = await rt.runtime.run(held.id, 'still refused', { wait: true })
  assert.equal(refused.status, 'failed')
  assert.match(refused.error, /未确认停止/)
  // Every other session works, on the new version only.
  const other = rt.open('other')
  const done = await rt.runtime.run(other.id, 'hello', { wait: true })
  assert.equal(done.status, 'completed')
  const pid2 = adapter.pid
  assert.notEqual(pid2, pid1)
  assert.match(rt.transcript(other.id), /v=2\.0\.0/)
  assert.equal(box.asked(pid1).filter(m => m === 'session/prompt').length, 1, 'only the original turn ever reached the replaced process')
  assert.deepEqual(adapter.followStatus().draining.map(d => [d.version, d.stops]), [['1.0.0', 1]])

  // The user confirms the stop (#130): only now is the session free, and it continues on the new version.
  assert.deepEqual(rt.runtime.acknowledgeStop(held.id), { ok: true, acknowledged: 1, pending: false })
  const after = await rt.runtime.run(held.id, 'after ack', { wait: true })
  assert.equal(after.status, 'completed')
  const resumed = box.frames().filter(f => f.pid === pid2 && f.method === 'session/resume').map(f => f.params.sessionId)
  assert.deepEqual(resumed, [acpId], 'the same ACP session is resumed on the new version')
  await until(() => !alive(pid1), 'the replaced gateway process to exit')
  await until(() => adapter.followStatus().draining.length === 0, 'the replaced instance to be dropped')
  assert.deepEqual(adapter.unconfirmedGatewayStops(), [])
})

test('#229 a topic session keeps working across an upgrade: the run after it restores the session on the new version', { skip: !posix }, async t => {
  const box = sandbox(t)
  const cli = installCli(join(box.dir, 'opt', 'plain'), '1.0.0')
  const adapter = box.adapter(plainManifest(cli))
  const rt = await runtimeOn(t, box, adapter)
  const s = rt.open('topic')
  assert.equal((await rt.runtime.run(s.id, 'first', { wait: true })).status, 'completed')
  const pid1 = adapter.pid
  assert.equal(rt.runtime.hasLiveSession(s.id), true)
  installCli(cli, '2.0.0')
  // Nothing polls here: the run itself finds the new install.
  const second = await rt.runtime.run(s.id, 'second', { wait: true })
  assert.equal(second.status, 'completed')
  const pid2 = adapter.pid
  assert.notEqual(pid2, pid1)
  assert.match(rt.transcript(s.id), /v=1\.0\.0 echo:[\s\S]*v=2\.0\.0 echo:/)
  assert.deepEqual(box.asked(pid1).filter(m => m === 'session/prompt').length, 1)
  assert.deepEqual(box.frames().filter(f => f.pid === pid2 && /^session\/(new|resume|load)$/.test(f.method || '')).map(f => f.method), ['session/resume'])
  await until(() => !alive(pid1), 'the replaced process to exit')
})

// ── Where "the local version" comes from, and what counts as a change ────────────────────────────────────────────

test('#229 an npx pin runs only while no local CLI is installed; a CLI that vanishes mid-upgrade is waited for, a removed one gives way to the pin', { skip: !posix }, async t => {
  const box = sandbox(t)
  installNpx(box.bin)
  const cli = join(box.dir, 'opt', 'qwen')
  let clock = 1_000_000
  const adapter = box.adapter(qwen, { INFINITE_CODE_QWEN_BIN: cli }, { now: () => clock, installMissingGraceMs: 60_000 })
  const turn = async text => {
    if (!adapter.hasSession('s')) await adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
    return say(adapter, 's', text)
  }
  // Not installed: the manifest pin, through npx.
  assert.equal((await turn('one')).version, 'pin-0.29.8')
  assert.deepEqual([adapter.followStatus().via, adapter.followStatus().source], ['npx', 'pin'])
  // The user installs the CLI: it replaces the pin from the next call on.
  installCli(cli, '1.0.0')
  const local = await turn('two')
  assert.equal(local.version, '1.0.0')
  assert.deepEqual([adapter.followStatus().via, adapter.followStatus().source, adapter.followStatus().command], ['launch', 'local', cli])
  // An installer removes the old file before it writes the new one. That is no reason to fall back to the pin:
  // nothing new exists yet, the running process stays, and the status says what is being waited for.
  fs.rmSync(cli)
  assert.equal(adapter.checkInstall(), false)
  assert.equal(adapter.followStatus().missingSince, clock)
  clock += 59_000
  const during = await turn('three')
  assert.deepEqual([during.version, during.pid], ['1.0.0', local.pid])
  installCli(cli, '1.1.0')
  const upgraded = await turn('four')
  assert.equal(upgraded.version, '1.1.0')
  assert.equal(adapter.followStatus().missingSince, 0)
  assert.equal(adapter.followStatus().lastSwitch.reason, 'local install changed')
  // Removed for good (uninstalled): after the grace the harness is what the host now resolves to, the pin.
  fs.rmSync(cli)
  assert.equal(adapter.checkInstall(), false)
  clock += 60_000
  assert.equal(adapter.checkInstall(), true)
  assert.equal(adapter.followStatus().lastSwitch.reason, 'local install removed')
  assert.equal((await turn('five')).version, 'pin-0.29.8')
  assert.equal(adapter.followStatus().switches, 3)
  await until(() => !alive(upgraded.pid), 'the process of the removed CLI to exit')
})

test('#229 an ACP wrapper is handed the CLI installed on this host; an explicit variable is kept; without the CLI the wrapper runs its own copy', { skip: !posix }, async t => {
  const box = sandbox(t)
  installNpx(box.bin)
  const cli = join(box.dir, 'opt', 'claude')
  // Echo what the wrapper process was given.
  const probe = async env => {
    const adapter = box.adapter(claude, { FAKE_ACP_VERSION_ENV: 'CLAUDE_CODE_EXECUTABLE', ...env })
    await adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
    const answer = await say(adapter, 's', 'which')
    const status = adapter.followStatus()
    await adapter.dispose()
    return { version: answer.version, companion: status.companion }
  }
  assert.deepEqual(await probe({ INFINITE_CODE_CLAUDE_BIN: cli }), { version: 'pin-0.115.1', companion: null }, 'no local claude: nothing is injected')
  installCli(cli, '2.1.351')
  assert.deepEqual(await probe({ INFINITE_CODE_CLAUDE_BIN: cli }), {
    version: '2.1.351', companion: { env: 'CLAUDE_CODE_EXECUTABLE', path: cli, version: '', explicit: false },
  })
  const chosen = installCli(join(box.dir, 'opt', 'claude-chosen'), '2.0.9')
  assert.deepEqual(await probe({ INFINITE_CODE_CLAUDE_BIN: cli, CLAUDE_CODE_EXECUTABLE: chosen }), {
    version: '2.0.9', companion: { env: 'CLAUDE_CODE_EXECUTABLE', path: chosen, version: '', explicit: true },
  })
})

test('#229 INFINITE_CODE_FOLLOW_LOCAL=0 restores the pre-#229 launch: pins run as pinned, nothing is followed', { skip: !posix }, async t => {
  const box = sandbox(t)
  installNpx(box.bin)
  const off = { INFINITE_CODE_FOLLOW_LOCAL: '0' }
  // An npx harness with a local CLI still runs its pin (only dsh ran natively before #229).
  const qwenCli = installCli(join(box.dir, 'opt', 'qwen'), '1.0.0')
  const pinned = box.adapter(qwen, { INFINITE_CODE_QWEN_BIN: qwenCli, ...off })
  await pinned.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
  assert.equal((await say(pinned, 's', 'one')).version, 'pin-0.29.8')
  assert.deepEqual([pinned.followStatus().enabled, pinned.followStatus().source, pinned.followStatus().identity], [false, 'pin', ''])
  // A wrapper gets no companion variable.
  const claudeCli = installCli(join(box.dir, 'opt', 'claude'), '2.1.351')
  const wrapper = box.adapter(claude, { INFINITE_CODE_CLAUDE_BIN: claudeCli, FAKE_ACP_VERSION_ENV: 'CLAUDE_CODE_EXECUTABLE', ...off })
  await wrapper.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
  assert.equal((await say(wrapper, 's', 'one')).version, 'pin-0.115.1')
  assert.equal(wrapper.followStatus().companion, null)
  // A launch-only CLI keeps the process it started, as before, whatever happens to the file. (The pre-#229 launch
  // reads the kernel's own environment, not the adapter's.)
  const kimiCli = installCli(join(box.dir, 'opt', 'kimi'), '1.0.0')
  withProcessEnv(t, { INFINITE_CODE_KIMI_BIN: kimiCli })
  const fixed = box.adapter(kimi, { INFINITE_CODE_KIMI_BIN: kimiCli, ...off })
  await fixed.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
  const before = await say(fixed, 's', 'one')
  installCli(kimiCli, '2.0.0')
  assert.equal(fixed.checkInstall(), false)
  assert.equal(fixed.hasSession('s'), true)
  const after = await say(fixed, 's', 'two')
  assert.deepEqual([after.version, after.pid], ['1.0.0', before.pid])
  assert.equal(fixed.followStatus().switches, 0)
})

test('#229 the catalog and capabilities of a replaced install are not advertised; reports are ordered across installs', { skip: !posix }, async t => {
  const box = sandbox(t)
  const cli = join(box.dir, 'opt', 'plain')
  const models = ids => ({ FAKE_ACP_MODELS: JSON.stringify({ currentModelId: ids[0], availableModels: ids.map(modelId => ({ modelId })) }) })
  installCli(cli, '1.0.0', { ...models(['old-a', 'old-b']), FAKE_ACP_LATE_CONFIG: '1' })
  const adapter = box.adapter(plainManifest(cli))
  const reports = []
  adapter.onCatalog(r => reports.push([r.seq, r.models.map(m => m.id || m.modelId || m)]))
  await adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
  assert.deepEqual(adapter.models.map(m => m.id), ['old-a', 'old-b'])
  const seq1 = adapter.catalogSeq
  // A turn still runs on the old install when it is replaced; at its end that process announces its models again.
  const oldPid = adapter.pid
  const turnGate = createFileGate(box.dir, 'turn-catalog')
  const slow = say(adapter, 's', `${turnGate.promptTokens} report`)
  await turnGate.waitReady({ label: 'the turn to reach the old process' })
  installCli(cli, '2.0.0', models(['new-a']))
  assert.equal(adapter.checkInstall(), true)
  // Right after the switch nothing of the old install is offered, before the new one has reported anything.
  assert.deepEqual(adapter.models, [])
  assert.ok(adapter.catalogSeq > seq1, 'a mark taken on the old catalog no longer matches')
  await adapter.createSession({ sessionId: 'fresh', cwd: box.dir, mcpServers: [] })
  assert.deepEqual(adapter.models.map(m => m.id), ['new-a'])
  assert.deepEqual(reports.map(r => r[1]), [['old-a', 'old-b'], ['new-a']])
  assert.ok(reports[1][0] > reports[0][0], 'catalog reports keep increasing across installs')
  // What the replaced process announces while it finishes its turn is not passed on as this harness's catalog.
  turnGate.release()
  assert.deepEqual([(await slow).version, box.frames().filter(f => f.pid === oldPid).length > 0], ['1.0.0', true])
  assert.deepEqual(reports.map(r => r[1]), [['old-a', 'old-b'], ['new-a']])
  assert.deepEqual(adapter.models.map(m => m.id), ['new-a'])
})

// ── Installation identity and launch resolution (no process is started) ──────────────────────────────────────────

const script = (path, body, mode = 0o755) => { fs.mkdirSync(join(path, '..'), { recursive: true }); fs.writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode }); return path }
// An npm package installed under `prefix` (the layout of `npm install -g`): lib/node_modules/<name> with a bin
// file, and bin/<command> linking to it.
function npmInstall(prefix, name, version, command, body = 'console.log(1)') {
  const pkg = join(prefix, 'lib', 'node_modules', ...name.split('/'))
  fs.mkdirSync(join(pkg, 'dist'), { recursive: true })
  fs.writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, version, bin: { [command]: 'dist/cli.js' } }))
  fs.writeFileSync(join(pkg, 'dist', 'cli.js'), `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 })
  fs.mkdirSync(join(prefix, 'bin'), { recursive: true })
  const link = join(prefix, 'bin', command)
  fs.rmSync(link, { force: true })
  fs.symlinkSync(join(pkg, 'dist', 'cli.js'), link)
  return link
}

test('#229 install identity: every way an upgrade lands changes it; moving a file away and back or a chmod does not', { skip: !posix }, t => {
  const box = sandbox(t)
  const id = path => installIdentity(path).id
  // What a stat tells apart. utimes cannot restore the nanoseconds of a stat, so "the same mtime" is a whole second.
  const WHEN = 1_700_000_000
  const seen = path => { const st = fs.statSync(path, { bigint: true }); return [st.ino, st.size, st.mtimeNs].join(' ') }
  // A new file renamed over the old one (most installers).
  const tool = script(join(box.dir, 'a', 'tool'), 'echo 1')
  const first = id(tool)
  assert.match(first, /^[a-f0-9]{64}$/)
  assert.equal(id(tool), first, 'stable while nothing changes')
  fs.writeFileSync(`${tool}.next`, '#!/bin/sh\necho 2\n', { mode: 0o755 })
  fs.renameSync(`${tool}.next`, tool)
  fs.utimesSync(tool, WHEN, WHEN)
  const second = id(tool)
  assert.notEqual(second, first)
  // Rewritten in place with the same size and the same mtime: the content still counts.
  const stat2 = seen(tool)
  fs.writeFileSync(tool, '#!/bin/sh\necho 3\n')
  fs.utimesSync(tool, WHEN, WHEN)
  assert.equal(seen(tool), stat2, 'the same file by its stat')
  assert.notEqual(id(tool), second)
  // Not another installation: the same file moved away and back, or its mode changed.
  const third = id(tool)
  fs.renameSync(tool, `${tool}.moved`)
  assert.deepEqual(installIdentity(tool), { id: '', real: '', version: '', packageName: '' }, 'missing mid-replacement: no identity')
  fs.renameSync(`${tool}.moved`, tool)
  fs.chmodSync(tool, 0o700)
  assert.equal(id(tool), third)
  assert.equal(id(join(box.dir, 'a')), '', 'a directory is not a launcher')

  // `claude update`: a stable path linked to a per-version file.
  const v1 = script(join(box.dir, 'versions', '2.1.337'), 'echo 2.1.337')
  const v2 = script(join(box.dir, 'versions', '2.1.351'), 'echo 2.1.351')
  const link = join(box.dir, 'local-bin', 'claude')
  fs.mkdirSync(join(link, '..'))
  fs.symlinkSync(v1, link)
  const linked = installIdentity(link)
  assert.equal(linked.real, fs.realpathSync(v1))
  fs.rmSync(link)
  fs.symlinkSync(v2, link)
  assert.notEqual(id(link), linked.id)
  assert.equal(installIdentity(link).real, fs.realpathSync(v2))

  // `npm install -g`: the launcher is a bin of a package; the package version is known without running anything.
  const prefix = join(box.dir, 'npm')
  const bin = npmInstall(prefix, '@scope/agent', '1.2.3', 'agent')
  const cli = fs.realpathSync(bin)
  fs.utimesSync(cli, WHEN, WHEN)
  const pkg = installIdentity(bin)
  assert.deepEqual([pkg.version, pkg.packageName], ['1.2.3', '@scope/agent'])
  // An upgrade that leaves an identical launcher file (same bytes, same mtime: tarballs carry fixed times).
  const launcher = seen(cli)
  npmInstall(prefix, '@scope/agent', '1.2.4', 'agent')
  fs.utimesSync(cli, WHEN, WHEN)
  assert.equal(seen(cli), launcher, 'the same launcher by its stat: only package.json tells')
  const upgraded = installIdentity(bin)
  assert.equal(upgraded.version, '1.2.4')
  assert.notEqual(upgraded.id, pkg.id)
  // A package.json that merely sits above a file is not its installation.
  const stray = script(join(prefix, 'lib', 'node_modules', '@scope', 'agent', 'dist', 'other.js'), 'echo other')
  assert.deepEqual([installIdentity(stray).version, installIdentity(stray).packageName], ['', ''])

  // A forwarding script (uv tool / pipx / Hermes launcher): its target is part of the installation.
  const target = script(join(box.dir, 'venv', 'bin', 'hermes'), 'echo target-1')
  const wrapper = script(join(box.dir, 'fwd', 'hermes'), `exec "${target}" "$@"`)
  assert.equal(forwardingTarget(fs.readFileSync(wrapper, 'utf8')), target)
  const forwarded = id(wrapper)
  fs.writeFileSync(`${target}.next`, '#!/bin/sh\necho target-2\n', { mode: 0o755 })
  fs.renameSync(`${target}.next`, target)
  assert.notEqual(id(wrapper), forwarded, 'the wrapper is unchanged, what it runs is not')
  // A target too large to be read (a compiled binary) counts by its file: a new one of the same size renamed over it.
  const binary = join(box.dir, 'venv', 'bin', 'engine')
  fs.writeFileSync(binary, Buffer.alloc(70_000, 1), { mode: 0o755 })
  const launcherOfBinary = script(join(box.dir, 'fwd', 'engine'), `exec "${binary}" "$@"`)
  const compiled = id(launcherOfBinary)
  assert.equal(id(launcherOfBinary), compiled)
  fs.writeFileSync(`${binary}.next`, Buffer.alloc(70_000, 2), { mode: 0o755 })
  fs.renameSync(`${binary}.next`, binary)
  assert.notEqual(id(launcherOfBinary), compiled)
  // Only a literal absolute exec is followed; nothing is evaluated.
  for (const body of ['exec "$HOME/bin/x" "$@"', 'exec "`which x`" "$@"', 'exec relative/x "$@"', `exec "${target}" --flag "$@"`, `. /etc/profile\nexec "${target}" "$@"`]) {
    assert.equal(forwardingTarget(`#!/bin/sh\n${body}\n`), '')
  }
})

test('#229 launch resolution: an npx cache is no installation, a wrapper command counts only as the bin of its pinned package', { skip: !posix }, t => {
  const box = sandbox(t)
  const resolve = (manifest, env = {}) => resolveHarnessLaunch(manifest, { env: { PATH: `${box.bin}:/usr/bin:/bin`, HOME: box.dir, ...env }, home: box.dir })
  const pin = '@agentclientprotocol/claude-agent-acp'
  script(join(box.bin, 'npx'), 'exit 0')
  // Nothing installed: the pin, through npx, with no companion variable.
  const bare = resolve(claude)
  assert.deepEqual([bare.via, bare.source, bare.command, bare.args, bare.env, bare.companion, bare.pinnedVersion],
    ['npx', 'pin', 'npx', ['-y', `${pin}@0.115.1`], {}, null, '0.115.1'])
  assert.match(bare.identity, /^[a-f0-9]{64}$/)
  // What npx downloaded for the pin sits in its cache, with the wrapper's bin and the bundled claude. A shell that
  // npx prepared has that .bin first on PATH. It is not followed: it is the pin.
  const cache = join(box.dir, '.npm', '_npx', 'a7d266edeee74adc')
  npmInstall(cache, pin, '0.115.1', 'claude-agent-acp')
  npmInstall(cache, '@anthropic-ai/claude-code', '2.1.337', 'claude')
  const cached = resolve(claude, { PATH: `${join(cache, 'bin')}:${box.bin}:/usr/bin:/bin` })
  assert.deepEqual([cached.source, cached.command, cached.companion], ['pin', 'npx', null])
  assert.equal(cached.identity, bare.identity)
  // The cache's .bin in front does not hide a CLI installed further along PATH: that one is the local install.
  const real = script(join(box.dir, 'real', 'claude'), 'echo 2.1.351')
  const behind = resolve(claude, { PATH: `${join(cache, 'bin')}:${join(box.dir, 'real')}:${box.bin}:/usr/bin:/bin` })
  assert.deepEqual([behind.source, behind.companion?.path, behind.env], ['pin', real, { CLAUDE_CODE_EXECUTABLE: real }])
  fs.rmSync(join(box.dir, 'real'), { recursive: true })
  // Reached through a link outside the cache, it still is the cache.
  fs.symlinkSync(join(cache, 'bin', 'claude'), join(box.bin, 'claude'))
  assert.equal(resolve(claude).companion, null)
  fs.rmSync(join(box.bin, 'claude'))
  // A command of that name from another package is not the wrapper.
  const prefix = join(box.dir, 'global')
  npmInstall(prefix, 'someone-elses-tool', '9.9.9', 'claude-agent-acp')
  const env = { PATH: `${join(prefix, 'bin')}:${box.bin}:/usr/bin:/bin` }
  assert.equal(resolve(claude, env).source, 'pin')
  // The wrapper package installed globally (npm install -g): it runs in place of the pin, with the pin's arguments.
  const wrapperBin = npmInstall(prefix, pin, '0.116.0', 'claude-agent-acp')
  const local = resolve(claude, env)
  assert.deepEqual([local.via, local.source, local.command, local.name, local.args, local.version, local.pinnedVersion],
    ['launch', 'local', wrapperBin, 'claude-agent-acp', [], '0.116.0', '0.115.1'])
  // The local claude CLI is handed to either of them; its upgrade is a new installation of the harness.
  const claudeCli = script(join(box.dir, 'local', 'claude'), 'echo 2.1.351')
  const withCli = resolve(claude, { ...env, INFINITE_CODE_CLAUDE_BIN: claudeCli })
  assert.deepEqual(withCli.env, { CLAUDE_CODE_EXECUTABLE: claudeCli })
  assert.deepEqual([withCli.companion.env, withCli.companion.path, withCli.companion.explicit], ['CLAUDE_CODE_EXECUTABLE', claudeCli, false])
  assert.notEqual(withCli.identity, local.identity)
  fs.writeFileSync(claudeCli, '#!/bin/sh\necho 2.1.352\n')
  assert.notEqual(resolve(claude, { ...env, INFINITE_CODE_CLAUDE_BIN: claudeCli }).identity, withCli.identity)
  // INFINITE_CODE_FOLLOW_LOCAL: only an explicit off value turns following off.
  for (const [value, on] of [[undefined, true], ['', true], ['1', true], ['0', false], ['false', false], ['OFF', false], ['no', false]]) {
    assert.equal(followLocalEnabled({ INFINITE_CODE_FOLLOW_LOCAL: value }), on, String(value))
  }
  const off = resolve(claude, { ...env, INFINITE_CODE_CLAUDE_BIN: claudeCli, INFINITE_CODE_FOLLOW_LOCAL: '0' })
  assert.deepEqual([off.follow, off.source, off.command, off.env, off.companion, off.identity], [false, 'pin', 'npx', {}, null, ''])
  assert.equal(INSTALL_MISSING_GRACE_MS, 60_000)
})

test('#229 manifest: `follow` shapes that are accepted, every rejection, and what the registered harnesses declare', () => {
  const meta = (m, follow) => ({ ...m, _meta: { 'infinite-code': { ...m._meta['infinite-code'], follow } } })
  const cursor = registry.get('cursor-cli')
  for (const follow of [{ commands: ['qwen'] }, { companion: { env: 'QWEN_BIN', commands: ['qwen', 'qwen-code'] } }, { commands: ['a.b_c-1'], companion: { env: 'X', commands: ['x'] } }]) {
    assert.doesNotThrow(() => validateHarnessManifest(meta(qwen, follow)), JSON.stringify(follow))
  }
  for (const [manifest, follow, why] of [
    [qwen, 'qwen', /follow.*must be an object/],
    [qwen, {}, /follow.*needs one of commands, companion/],
    [qwen, { commands: ['qwen'], auto: true }, /follow.*auto/],
    [qwen, { commands: [] }, /follow\.commands.*non-empty/],
    [qwen, { commands: ['bin/qwen'] }, /follow\.commands.*command names/],
    [qwen, { commands: ['/usr/local/bin/qwen'] }, /follow\.commands.*command names/],
    [qwen, { commands: [7] }, /follow\.commands/],
    [kimi, { commands: ['kimi'] }, /follow\.commands.*needs distribution\.npx or distribution\.uvx and no launch/],
    [qwen, { companion: 'qwen' }, /follow\.companion.*must be an object/],
    [qwen, { companion: { env: 'lower_case', commands: ['x'] } }, /follow\.companion\.env/],
    [qwen, { companion: { env: 'X' } }, /follow\.companion\.commands/],
    [qwen, { companion: { env: 'X', commands: ['x'], args: [] } }, /follow\.companion.*args/],
    [cursor, { companion: { env: 'X', commands: ['x'] } }, /follow.*ACP-only/],
  ]) {
    assert.throws(() => validateHarnessManifest(meta(manifest, follow)), why, JSON.stringify(follow))
  }
  assert.deepEqual([[...FOLLOW_KEYS], [...FOLLOW_COMPANION_KEYS]], [['commands', 'companion'], ['env', 'commands']])
  // The registered manifests: launch-only harnesses run the local CLI by construction and declare nothing.
  const declared = Object.fromEntries(registry.list().map(m => [m.id, m._meta['infinite-code'].follow]).filter(([, f]) => f))
  assert.deepEqual(declared, {
    'auggie-acp': { commands: ['auggie'] },
    'claude-acp': { commands: ['claude-agent-acp'], companion: { env: 'CLAUDE_CODE_EXECUTABLE', commands: ['claude'] } },
    'cline-acp': { commands: ['cline'] },
    'codex-acp': { commands: ['codex-acp'], companion: { env: 'CODEX_PATH', commands: ['codex'] } },
    'dsh-acp': { commands: ['dsh'] },
    'opencode-acp': { commands: ['opencode'] },
    'qwen-acp': { commands: ['qwen'] },
  })
  for (const m of ACP) assert.ok(m.launch || m._meta['infinite-code'].follow, `${m.id}: launch-only or declares what it follows`)
})

test('#229 stream-json: every turn starts the installed CLI; a replaced one is asked for its version again', { skip: !posix }, async t => {
  const box = sandbox(t)
  const cursor = registry.get('cursor-cli')
  const cli = join(box.bin, 'cursor-agent')
  const install = version => { fs.writeFileSync(`${cli}.next`, `#!/bin/sh\necho run >> "${cli}.runs"\necho ${version}\n`, { mode: 0o755 }); fs.renameSync(`${cli}.next`, cli) }
  const runs = () => (fs.existsSync(`${cli}.runs`) ? fs.readFileSync(`${cli}.runs`, 'utf8').split('\n').filter(Boolean).length : 0)
  install('1.0.0')
  const adapter = createStreamJsonAdapter({ manifest: cursor, cwd: box.dir, log: box.log, env: { PATH: `${box.bin}:/usr/bin:/bin`, HOME: box.dir } })
  t.after(() => adapter.dispose())
  assert.deepEqual(await adapter.detect(), { installed: true, version: '1.0.0' })
  assert.deepEqual(await adapter.detect(), { installed: true, version: '1.0.0' })
  assert.equal(runs(), 1, 'the version is kept while the installation is the same')
  assert.equal(adapter.checkInstall(), false)
  install('2.0.0')
  assert.equal(adapter.checkInstall(), true)
  assert.equal(adapter.agentInfo, null, 'the old version is not reported any more')
  assert.deepEqual(await adapter.detect(), { installed: true, version: '2.0.0' })
  install('3.0.0')
  assert.equal((await adapter.start()).version, '3.0.0', 'start() notices by itself')
  assert.equal(runs(), 3)
})

// ── What the kernel shows and when it looks ──────────────────────────────────────────────────────────────────────

test('#229 get-state reports the installation in effect, the switch and what is still draining; the matrix is re-sent when it happens', { skip: !posix }, async t => {
  clearCliVersionCache()
  const box = sandbox(t)
  const cli = installCli(join(box.dir, 'opt', 'kimi'), '1.0.0')
  withProcessEnv(t, { INFINITE_CODE_KIMI_BIN: cli })
  const adapter = box.adapter(kimi, { INFINITE_CODE_KIMI_BIN: cli })
  const events = []
  const core = createCoreEngine({
    dataDir: join(box.dir, 'data'), workspaceDir: box.dir, harnessAutoProbe: false, adapters: { kimi: adapter }, log: box.log,
    registry: { list: () => [kimi], get: id => (id === kimi.id ? kimi : null), byEngine: e => (e === 'kimi' ? kimi : null) },
    emitEvent: (type, payload) => events.push({ type, payload }),
  })
  t.after(() => core.dispose())
  const status = async () => (await core.dispatchRpc('get-state')).harnesses[0].status
  const idle = await status()
  assert.deepEqual([idle.via, idle.installed, idle.binaryPath], ['launch', true, cli])
  assert.deepEqual(idle.follow, { enabled: true, source: 'local', runningVersion: '', pid: null, preflight: null, switches: 0, lastSwitch: null, missingSince: 0, draining: [] })

  await adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
  const turnGate = createFileGate(box.dir, 'turn-status')
  const slow = say(adapter, 's', `${turnGate.promptTokens} report`)
  await turnGate.waitReady({ label: 'the turn to start' })
  const pid1 = adapter.pid
  assert.deepEqual([(await status()).follow.runningVersion, (await status()).follow.pid], ['1.0.0', pid1])

  installCli(cli, '2.0.0')
  const sentBefore = events.filter(e => e.type === 'core.harnesses.updated').length
  // A manual refresh looks at the installation first (the watch poll and every call that starts work do the same).
  const refreshed = await core.dispatchRpc('refresh-harnesses', { id: 'kimi-acp', force: false })
  const row = refreshed.harnesses[0].status
  assert.equal(row.follow.switches, 1)
  assert.deepEqual([row.follow.lastSwitch.reason, row.follow.lastSwitch.from], ['local install changed', '1.0.0'])
  assert.deepEqual(row.follow.draining.map(d => [d.version, d.pid, d.calls, d.sessions]), [['1.0.0', pid1, 1, 1]])
  const sent = events.filter(e => e.type === 'core.harnesses.updated').slice(sentBefore)
  assert.ok(sent.some(e => e.payload.harnessId === 'kimi-acp' && e.payload.harnesses[0].status.follow.switches === 1), 'the switch was pushed')
  // Preflight result and the end of draining are pushed too: the page needs no polling to follow them.
  await until(() => events.some(e => e.type === 'core.harnesses.updated' && e.payload.harnesses[0].status.follow.preflight?.state === 'ok'), 'the preflight to be pushed')
  turnGate.release()
  assert.equal((await slow).version, '1.0.0')
  await until(() => events.some(e => e.type === 'core.harnesses.updated' && e.payload.harnesses[0].status.follow.switches === 1
    && e.payload.harnesses[0].status.follow.draining.length === 0), 'the end of draining to be pushed')
  const after = await status()
  assert.deepEqual([after.follow.runningVersion, after.follow.lastSwitch.to, after.follow.draining], ['2.0.0', '2.0.0', []])
  assert.notEqual(after.follow.pid, pid1)
  assert.equal(after.state, 'unknown', 'the new install has not opened a session yet: not reported as available')
  assert.match(after.reason, /initialize/)
})

test('#229 an idle engine follows a local upgrade on the kernel\'s own watch: no call and no refresh is needed', { skip: !posix }, async t => {
  clearCliVersionCache()
  const box = sandbox(t)
  const cli = installCli(join(box.dir, 'opt', 'kimi'), '1.0.0')
  withProcessEnv(t, { INFINITE_CODE_KIMI_BIN: cli })
  const env = { PATH: `${box.bin}:/usr/bin:/bin`, HOME: box.dir, INFINITE_CODE_KIMI_BIN: cli }
  const adapter = box.adapter(kimi, env)
  const events = []
  // The catalog probe never answers here, so nothing but the watch tick itself can have asked the adapter.
  let release
  const probing = new Promise(resolve => { release = resolve })
  const core = createCoreEngine({
    dataDir: join(box.dir, 'data'), workspaceDir: box.dir, adapters: { kimi: adapter }, log: box.log,
    registry: { list: () => [kimi], get: id => (id === kimi.id ? kimi : null), byEngine: e => (e === 'kimi' ? kimi : null) },
    emitEvent: (type, payload) => events.push({ type, payload }),
    harnessAutoProbe: true, harnessWatchIntervalMs: 40, discoveryEnv: env, discoveryHome: box.dir,
    discoverHarnessFn: () => probing.then(() => ({ ok: true, state: 'unknown', stage: 'local', models: [] })),
  })
  t.after(async () => { release(); await core.dispose() })
  await adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
  assert.equal((await say(adapter, 's', 'one')).version, '1.0.0')
  const pid1 = adapter.pid
  const follow = async () => (await core.dispatchRpc('get-state')).harnesses[0].status.follow
  assert.equal((await follow()).switches, 0)

  installCli(cli, '2.0.0')
  // From here on the test only reads state.
  await until(async () => (await follow()).switches === 1, 'the watch to notice the new install', 5000)
  // The old install was in use: the new one is started at once and says what it is.
  await until(async () => (await follow()).runningVersion === '2.0.0', 'the new install to be started')
  await until(() => !alive(pid1), 'the replaced process to exit')
  const after = await follow()
  assert.deepEqual([after.lastSwitch.from, after.lastSwitch.to, after.preflight.state, after.draining], ['1.0.0', '2.0.0', 'ok', []])
  assert.ok(events.some(e => e.type === 'core.harnesses.updated' && e.payload.harnesses[0].status.follow.switches === 1), 'pushed to the page')
  assert.deepEqual(box.asked(pid1).filter(m => m === 'session/prompt').length, 1)
  assert.equal((await say(adapter, 's', 'two')).version, '2.0.0')
})

test('#229 discovery: a changed installation is read again at once, also after a restart; the watch tick asks the adapters first', { skip: !posix }, async t => {
  const box = sandbox(t)
  const cli = script(join(box.dir, 'opt', 'kimi'), 'echo 1.0.0')
  const env = { PATH: `${box.bin}:/usr/bin:/bin`, HOME: box.dir, INFINITE_CODE_KIMI_BIN: cli }
  let now = 1_000_000, polls = 0
  const probes = []
  const open = () => createHarnessDiscoveryService({
    registry: { list: () => [kimi], get: () => kimi }, dataDir: box.dir, env, home: box.dir, clock: () => now, log: box.log,
    onPoll: () => polls++,
    discoverFn: async () => { probes.push(fs.readFileSync(cli, 'utf8').split('\n')[1]); return { ok: true, state: 'available', stage: 'discovery', models: [{ id: `m-${probes.length}` }] } },
  })
  let svc = open()
  t.after(() => svc.dispose())
  const first = await svc.refreshOne('kimi-acp')
  assert.match(first.installId, /^[a-f0-9]{64}$/)
  assert.deepEqual(svc.pollAuthChanges(), [])
  assert.equal(polls, 1, 'every watch tick asks the adapters about their installation')
  // Replaced within the reprobe interval: the catalog of the old installation is not kept for five minutes.
  script(cli, 'echo 2.0.0')
  assert.deepEqual(svc.pollAuthChanges(), ['kimi-acp'])
  await until(() => !svc.isProbing('kimi-acp'), 'the reprobe')
  assert.deepEqual(probes, ['echo 1.0.0', 'echo 2.0.0'])
  assert.notEqual(svc.getEntry('kimi-acp').installId, first.installId)
  assert.deepEqual(svc.pollAuthChanges(), [], 'one reprobe per installation')
  // A command that is merely missing (mid-upgrade) starts nothing and keeps the catalog.
  fs.renameSync(cli, `${cli}.moved`)
  assert.deepEqual(svc.pollAuthChanges(), [])
  assert.deepEqual(svc.getEntry('kimi-acp').models.map(m => m.id), ['m-2'])
  fs.renameSync(`${cli}.moved`, cli)
  assert.deepEqual(svc.pollAuthChanges(), [])
  // Upgraded while the kernel was down: the persisted catalog names another installation and is read again.
  svc.dispose()
  script(cli, 'echo 3.0.0')
  svc = open()
  assert.deepEqual(svc.getEntry('kimi-acp').models.map(m => m.id), ['m-2'], 'shown until the new answer')
  assert.deepEqual(svc.pollAuthChanges(), ['kimi-acp'])
  await until(() => !svc.isProbing('kimi-acp'), 'the reprobe after restart')
  assert.deepEqual(probes, ['echo 1.0.0', 'echo 2.0.0', 'echo 3.0.0'])
  // Unchanged across a restart: nothing is read again.
  svc.dispose()
  svc = open()
  assert.deepEqual(svc.pollAuthChanges(), [])
  assert.equal(probes.length, 3)
  assert.deepEqual((await svc.refreshOne('kimi-acp')).models.map(m => m.id), ['m-3'], 'the fresh catalog of this installation is kept')
  assert.equal(probes.length, 3)
  // The same upgrade met first by a plain refresh (start-up, a model list being opened) and not by the watch:
  // a catalog that is fresh by the clock but was read from another installation is not answered from the cache.
  svc.dispose()
  script(cli, 'echo 4.0.0')
  svc = open()
  const reread = await svc.refreshOne('kimi-acp')
  assert.deepEqual([probes.at(-1), reread.models.map(m => m.id)], ['echo 4.0.0', ['m-4']])
})

test('#229 discovery: an installation replaced while its catalog is being read is read again when that read ends, not after the reprobe interval', { skip: !posix }, async t => {
  const box = sandbox(t)
  const cli = script(join(box.dir, 'opt', 'kimi'), 'echo 1.0.0')
  const env = { PATH: `${box.bin}:/usr/bin:/bin`, HOME: box.dir, INFINITE_CODE_KIMI_BIN: cli }
  const probes = []
  let release
  const reading = new Promise(resolve => { release = resolve })
  // The clock stands still: a reprobe that waited for the interval would never come.
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [kimi], get: () => kimi }, dataDir: box.dir, env, home: box.dir, clock: () => 1_000_000, log: box.log,
    discoverFn: async () => {
      const n = probes.push(fs.readFileSync(cli, 'utf8').split('\n')[1])
      if (n === 1) await reading
      return { ok: true, state: 'available', stage: 'discovery', models: [{ id: `m-${n}` }] }
    },
  })
  t.after(() => { release(); return svc.dispose() })
  const first = svc.refreshOne('kimi-acp')
  await until(() => probes.length === 1, 'the first read to start')
  script(cli, 'echo 2.0.0')
  assert.deepEqual(svc.pollAuthChanges(), [], 'one read at a time: the change is queued')
  assert.equal(probes.length, 1)
  release()
  assert.deepEqual((await first).models.map(m => m.id), ['m-1'])
  await until(() => probes.length === 2 && !svc.isProbing('kimi-acp'), 'the read of the new installation')
  assert.deepEqual([probes, svc.getEntry('kimi-acp').models.map(m => m.id)], [['echo 1.0.0', 'echo 2.0.0'], ['m-2']])
})

test('#229 a switch made by a call reads the model list of the new install at once, not on the next watch tick', { skip: !posix }, async t => {
  clearCliVersionCache()
  const box = sandbox(t)
  const cli = installCli(join(box.dir, 'opt', 'kimi'), '1.0.0')
  withProcessEnv(t, { INFINITE_CODE_KIMI_BIN: cli })
  const env = { PATH: `${box.bin}:/usr/bin:/bin`, HOME: box.dir, INFINITE_CODE_KIMI_BIN: cli }
  const adapter = box.adapter(kimi, env)
  const probes = []
  // The watch does not tick within this test: only the switch itself can ask for the catalog again.
  const core = createCoreEngine({
    dataDir: join(box.dir, 'data'), workspaceDir: box.dir, adapters: { kimi: adapter }, log: box.log,
    registry: { list: () => [kimi], get: id => (id === kimi.id ? kimi : null), byEngine: e => (e === 'kimi' ? kimi : null) },
    harnessAutoProbe: true, harnessWatchIntervalMs: 3_600_000, discoveryEnv: env, discoveryHome: box.dir,
    discoverHarnessFn: async () => { probes.push(/# version: (\S+)/.exec(fs.readFileSync(cli, 'utf8'))?.[1]); return { ok: true, state: 'available', stage: 'discovery', models: [{ id: `m-${probes.length}` }] } },
  })
  t.after(() => core.dispose())
  await until(() => probes.length === 1, 'the start-up read')
  await adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
  assert.equal((await say(adapter, 's', 'one')).version, '1.0.0')
  assert.deepEqual(probes, ['1.0.0'])

  installCli(cli, '2.0.0')
  assert.equal((await say(adapter, 's', 'two')).version, '2.0.0')
  await until(() => probes.length === 2, 'the catalog of the new install')
  assert.deepEqual(probes, ['1.0.0', '2.0.0'])
})

test('#229 status rows name what each harness follows on this host', { skip: !posix }, t => {
  clearCliVersionCache()
  const box = sandbox(t)
  script(join(box.bin, 'npx'), 'exit 0')
  const row = (manifest, env = {}) => harnessStatus({ manifest, adapter: null, env: { HOME: box.dir, ...env }, PATH: box.bin, home: box.dir })
  // An npx harness without its CLI: the pin.
  const pinned = row(qwen)
  assert.deepEqual([pinned.via, pinned.installed, pinned.state], ['npx', false, 'not-installed'])
  // With the CLI installed: it runs in place of the pin (before #229 only dsh did).
  const cli = script(join(box.dir, 'opt', 'qwen'), 'echo 0.30.0')
  const local = row(qwen, { INFINITE_CODE_QWEN_BIN: cli })
  assert.deepEqual([local.via, local.command, local.installed, local.binaryPath, local.installedVersion], ['launch', 'qwen --acp', true, cli, ''])
  assert.deepEqual(local.follow, { enabled: true, source: 'local', pinnedVersion: '0.29.8' })
  assert.equal('adapterVersion' in local, false)
  // Installed through npm: its package version is the installed version at once, no --version needed.
  const prefix = join(box.dir, 'global')
  const npmBin = npmInstall(prefix, '@qwen-code/qwen-code', '0.31.2', 'qwen')
  const viaNpm = row(qwen, { INFINITE_CODE_QWEN_BIN: npmBin })
  assert.deepEqual([viaNpm.via, viaNpm.installedVersion], ['launch', '0.31.2'])
  // Off: the row is what it was before #229.
  const off = row(qwen, { INFINITE_CODE_QWEN_BIN: cli, INFINITE_CODE_FOLLOW_LOCAL: '0' })
  assert.deepEqual([off.via, off.command, 'installedVersion' in off, off.follow], ['npx', 'npx -y @qwen-code/qwen-code@0.29.8 --acp', false, { enabled: false, source: 'pin', pinnedVersion: '0.29.8' }])
})

test('#229 #257 follow notes & diagnostic adapter helper: adapter version label, switch, draining, failed start, missing command', () => {
  const at = Date.UTC(2026, 11, 18, 8, 0, 5) // 16:00:05 Beijing time, whatever the host timezone is
  const row = (follow, status = {}) => ({ id: 'claude-acp', version: '0.59.0', status: { state: 'available', ...status, follow } })
  // Nothing to say about an engine that simply follows its installation.
  assert.deepEqual(harnessFollowNotes(row({ enabled: true, source: 'local', switches: 0, lastSwitch: null, missingSince: 0, draining: [], preflight: null })), [])
  assert.deepEqual(harnessFollowNotes({ id: 'x', status: {} }), [], 'a row without follow data (not installed, older kernel)')
  // A companion harness: the CLI's version stays the main version; the wrapper's label is formatted for Advanced & Diagnostics (#257).
  const companion = row({ enabled: true, source: 'pin', pinnedVersion: '0.59.0', companion: { env: 'CLAUDE_CODE_EXECUTABLE', path: '/opt/claude', explicit: false, version: '2.1.0' }, runningVersion: '0.59.0', pid: 4242 }, { installedVersion: '2.1.0', adapterVersion: '0.59.0' })
  assert.equal(harnessVersionLabel(companion), 'v2.1.0')
  assert.equal(harnessAdapterLabel(companion), '适配器 v0.59.0')
  assert.equal(harnessRunningTitle(companion), '运行中进程 pid 4242，自报版本 0.59.0')
  assert.deepEqual(harnessFollowNotes(companion), [], 'the pin of the wrapper is not a missing local install')
  assert.equal(harnessAdapterLabel(row({ enabled: true, source: 'local' })), '')
  assert.equal(harnessRunningTitle(row({ enabled: true, source: 'local' })), '')
  // A switch, with the replaced version still finishing a turn and an unconfirmed stop.
  const switched = harnessFollowNotes(row({
    enabled: true, source: 'local', switches: 1, missingSince: 0, preflight: { state: 'ok', at, error: '' },
    lastSwitch: { at, reason: 'local install changed', from: '2.0.9', to: '安装 1a2b3c4d' },
    draining: [{ version: '2.0.9', identity: 'aaaa', pid: 7, since: at, calls: 1, sessions: 2, stops: 1 }],
  }))
  assert.deepEqual(switched.map(n => [n.key, n.tone, n.badge, n.text]), [
    ['draining-0', 'warn', '旧版本收尾', '2.0.9 不再承接新调用，等待 1 个在飞调用、2 个会话、1 个待确认停止结束'],
    ['switched', 'success', '已切换', '2.0.9 → 安装 1a2b3c4d（北京时间 12/18 16:00:05）'],
  ])
  // The new version does not start: said first, with the engine's own words, and that the old one is not used.
  const failed = harnessFollowNotes(row({ enabled: true, source: 'local', preflight: { state: 'failed', at, error: 'kimi-acp: process exited (code 3)' }, lastSwitch: { at, reason: 'x', from: '1.0.0', to: '2.0.0' }, draining: [] }))
  assert.deepEqual(failed.map(n => n.key), ['preflight-failed', 'switched'])
  assert.deepEqual([failed[0].tone, failed[0].badge, failed[0].text], ['danger', '新版本启动失败', '未回退旧版本：kimi-acp: process exited (code 3)'])
  assert.equal(harnessFollowNotes(row({ enabled: true, source: 'local', preflight: { state: 'failed', at, error: '' } }))[0].text, '未回退旧版本：引擎未给出原因')
  assert.deepEqual(harnessFollowNotes(row({ enabled: true, source: 'local', preflight: { state: 'pending', at, error: '' } })).map(n => [n.key, n.tone]), [['preflight-pending', 'info']])
  // The command is missing mid-update.
  const missing = harnessFollowNotes(row({ enabled: true, source: 'local', missingSince: at, draining: [] }))
  assert.deepEqual(missing.map(n => [n.key, n.tone, n.text]), [['missing', 'warn', '本机命令自北京时间 12/18 16:00:05 起找不到（可能正在更新），恢复后自动切到新版本']])
  // No local install: the pin is named as what runs. An explicit companion path is named with its variable.
  assert.deepEqual(harnessFollowNotes(row({ enabled: true, source: 'pin', pinnedVersion: '0.29.8' })).map(n => [n.key, n.text]), [['pinned', '未找到本机安装，按清单固定版本 v0.29.8 启动']])
  assert.deepEqual(harnessFollowNotes(row({ enabled: true, source: 'pin', pinnedVersion: '0.59.0', companion: { env: 'CLAUDE_CODE_EXECUTABLE', path: '/x/claude', explicit: true, version: '' } })).map(n => [n.key, n.text]),
    [['explicit', '由环境变量 CLAUDE_CODE_EXECUTABLE 指定：/x/claude']])
  // Off: one line for the whole list, no per-row notes.
  const off = row({ enabled: false, source: 'pin', pinnedVersion: '0.29.8' })
  assert.deepEqual(harnessFollowNotes(off), [])
  assert.equal(harnessFollowDisabled([companion, off]), true)
  assert.equal(harnessFollowDisabled([companion]), false)
  // English UI: the kernel's label for an unverified installation is translated, times stay Beijing time.
  const memory = { values: new Map(), getItem(k) { return this.values.get(k) ?? null }, setItem(k, v) { this.values.set(k, String(v)) } }
  writeLocale('en', memory)
  try {
    const en = harnessFollowNotes(row({ enabled: true, source: 'local', lastSwitch: { at, reason: 'x', from: '安装 0a0b0c0d', to: '2.0.0' }, draining: [] }))
    assert.deepEqual([en[0].badge, en[0].text], ['Switched', 'install 0a0b0c0d → 2.0.0 (12/18, 16:00:05 Beijing time)'])
    assert.equal(harnessAdapterLabel(companion), 'adapter v0.59.0')
  } finally { writeLocale('zh', memory) }
})

// ── #236 Preflight failure recovery, stale-failure isolation, and UI/get-state sync ──────────────────────────────

test('#229 #236 preflight failure clears when the same installation later succeeds via start, detect, createSession, prompt, setModel or compact; real failures stay failed', { skip: !posix }, async t => {
  const setupFailed = async (extraEnv = {}, manifest = kimi) => {
    const box = sandbox(t)
    const cli = installCli(join(box.dir, 'opt', 'cli'), '1.0.0', extraEnv)
    const authGate = join(box.dir, 'need-auth')
    const adapter = box.adapter(manifest, { INFINITE_CODE_KIMI_BIN: cli })
    await adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
    const first = await say(adapter, 's', 'one')
    assert.equal(first.version, '1.0.0')
    fs.writeFileSync(authGate, 'Authentication required: run `kimi login` first')
    installCli(cli, '2.0.0', { ...extraEnv, FAKE_ACP_INIT_ERROR_FILE: authGate })
    assert.equal(adapter.checkInstall(), true)
    const failed = await until(() => adapter.followStatus().preflight?.state === 'failed' && adapter.followStatus(), 'preflight to fail')
    assert.match(failed.preflight.error, /Authentication required/)
    await until(() => !alive(first.pid), 'old process to exit')
    return { box, cli, authGate, adapter }
  }

  // 1. Real failure stays failed across start / detect / createSession / prompt; changed startup error refreshes;
  //    then same-install start() recovery clears failed -> ok and pushes onFollow once (no duplicate spam).
  {
    const { box, authGate, adapter } = await setupFailed()
    const follows = []
    adapter.onFollow(s => follows.push(s))

    await assert.rejects(adapter.start(), /Authentication required/)
    assert.equal(adapter.followStatus().preflight.state, 'failed')
    assert.deepEqual(await adapter.detect(), { installed: false, version: '' })
    assert.equal(adapter.followStatus().preflight.state, 'failed')
    await assert.rejects(adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] }), /Authentication required/)
    assert.equal(adapter.followStatus().preflight.state, 'failed')
    await assert.rejects(adapter.prompt('s', 'blocked'), /Authentication required/)
    assert.equal(adapter.followStatus().preflight.state, 'failed')

    // Startup error changes while still broken: preflight stays failed and updates to the new reason.
    fs.writeFileSync(authGate, 'Temporary daemon error: retry later')
    await assert.rejects(adapter.start(), /Temporary daemon error/)
    assert.equal(adapter.followStatus().preflight.state, 'failed')
    assert.match(adapter.followStatus().preflight.error, /Temporary daemon error/)
    assert.ok(follows.some(s => s.preflight?.state === 'failed' && /Temporary daemon error/.test(s.preflight.error)))

    // Fix auth without replacing the CLI file (same installation identity, switches stays 1).
    fs.rmSync(authGate)
    const beforeClear = follows.length
    const info = await adapter.start()
    assert.equal(info.version, '2.0.0')
    const st = adapter.followStatus()
    assert.deepEqual([st.switches, st.preflight.state, st.preflight.error, st.runningVersion, st.lastSwitch.to],
      [1, 'ok', '', '2.0.0', '2.0.0'])
    assert.equal(follows.slice(beforeClear).filter(s => s.preflight?.state === 'ok').length, 1, 'recovery pushes onFollow once')
    assert.ok(box.lines.some(l => l.level === 'info' && /recovered \(start\)/.test(l.message)))

    // Repeat start() while already ok: no redundant follow notification.
    const afterClear = follows.length
    await adapter.start()
    assert.equal(follows.length, afterClear)
  }

  // 2. Same-install recovery via detect() ({ installed: true }).
  {
    const { authGate, adapter } = await setupFailed()
    const follows = []
    adapter.onFollow(s => follows.push(s))
    fs.rmSync(authGate)
    assert.deepEqual(await adapter.detect(), { installed: true, version: '2.0.0' })
    assert.deepEqual([adapter.followStatus().switches, adapter.followStatus().preflight.state, adapter.followStatus().preflight.error], [1, 'ok', ''])
    assert.equal(follows.filter(s => s.preflight?.state === 'ok').length, 1)
  }

  // 3. Same-install recovery via concurrent createSession() + prompt(): pushes recovery once, all sessions work.
  {
    const { box, authGate, adapter } = await setupFailed()
    const follows = []
    adapter.onFollow(s => follows.push(s))
    fs.rmSync(authGate)
    await Promise.all([
      adapter.createSession({ sessionId: 'a', cwd: box.dir, mcpServers: [] }),
      adapter.createSession({ sessionId: 'b', cwd: box.dir, mcpServers: [] }),
    ])
    assert.deepEqual([adapter.followStatus().switches, adapter.followStatus().preflight.state, adapter.followStatus().preflight.error], [1, 'ok', ''])
    assert.equal(follows.filter(s => s.preflight?.state === 'ok').length, 1, 'concurrent recovery notifies once')
    assert.equal((await say(adapter, 'a', 'hello')).version, '2.0.0')
  }

  // 4. Same-install recovery directly via prompt() on a detached session handed over from v1.
  {
    const { authGate, adapter } = await setupFailed()
    fs.rmSync(authGate)
    const reply = await say(adapter, 's', 'resumed directly')
    assert.equal(reply.version, '2.0.0')
    assert.deepEqual([adapter.followStatus().switches, adapter.followStatus().preflight.state, adapter.followStatus().preflight.error], [1, 'ok', ''])
  }

  // 5. Same-install start() succeeds inside createSession(), then session/new fails on MCP capability:
  //    stale startup failure clears while health() preserves the real MCP error.
  {
    const { box, authGate, adapter } = await setupFailed()
    fs.rmSync(authGate)
    await assert.rejects(
      adapter.createSession({ sessionId: 'mcp-fail', cwd: box.dir, mcpServers: [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:9/mcp/t' }] }),
      /mcpCapabilities\.http/,
    )
    assert.equal(adapter.agentInfo?.version, '2.0.0')
    assert.equal(adapter.health().state, 'error')
    assert.match(adapter.health().reason, /mcpCapabilities\.http/)
    assert.equal(adapter.followStatus().preflight.state, 'ok')
  }

  // 6. Same-install recovery via setModel() and compact() on a detached session.
  {
    const modelEnv = {
      FAKE_ACP_MODELS: JSON.stringify({ currentModelId: 'm1', availableModels: [{ modelId: 'm1' }, { modelId: 'm2' }] }),
      FAKE_ACP_PICKER: '1',
      FAKE_ACP_RESUME_FAIL: '1',
      FAKE_ACP_COMMANDS: JSON.stringify(['compact']),
    }
    const r1 = await setupFailed(modelEnv)
    fs.rmSync(r1.authGate)
    const switched = await r1.adapter.setModel('s', { model: 'm2' })
    assert.equal(switched.ok, true)
    assert.equal(r1.adapter.followStatus().preflight.state, 'ok')

    const r2 = await setupFailed(modelEnv)
    fs.rmSync(r2.authGate)
    const compacted = await r2.adapter.compact('s')
    assert.equal(compacted.stopReason, 'end_turn')
    assert.equal(r2.adapter.followStatus().preflight.state, 'ok')
  }
})

test('#229 #236 late failure of a replaced install never overwrites the new install success; old turn finishing never clears new install failure', { skip: !posix }, async t => {
  // 1. v1 -> v2 (slow gated preflight fail) -> v3 (fast ok) -> release v2 late failure.
  {
    const box = sandbox(t)
    const cli = installCli(join(box.dir, 'opt', 'kimi'), '1.0.0')
    const adapter = box.adapter(kimi, { INFINITE_CODE_KIMI_BIN: cli })
    await adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
    const v1 = await say(adapter, 's', 'one')
    assert.equal(v1.version, '1.0.0')

    const releaseV2 = join(box.dir, 'release-v2')
    installCli(cli, '2.0.0', { FAKE_ACP_INIT_UNTIL_FILE: releaseV2, FAKE_ACP_INIT_ERROR: 'Authentication required (old v2)' })
    assert.equal(adapter.checkInstall(), true)
    assert.equal(adapter.followStatus().preflight.state, 'pending')
    const v2Init = await until(() => box.frames().find(f => f.method === 'initialize' && f.pid !== v1.pid), 'v2 initialize frame')

    // Before v2's preflight finishes, v3 is installed and starts cleanly.
    installCli(cli, '3.0.0')
    assert.equal(adapter.checkInstall(), true)
    await until(() => adapter.followStatus().preflight?.state === 'ok' && adapter.followStatus().runningVersion === '3.0.0', 'v3 preflight ok')

    const followsAfterV3 = []
    adapter.onFollow(s => followsAfterV3.push(s))
    const warnsBefore = box.lines.filter(l => l.level === 'warn').length

    // Release v2's slow failing preflight: it must not overwrite v3's ok state or emit a failed status.
    fs.writeFileSync(releaseV2, '')
    await until(() => !alive(v2Init.pid), 'v2 process to exit')
    await until(() => adapter.followStatus().draining.length === 0, 'v2 to drain')
    assert.deepEqual([adapter.followStatus().preflight.state, adapter.followStatus().preflight.error, adapter.followStatus().runningVersion],
      ['ok', '', '3.0.0'])
    assert.equal(followsAfterV3.some(s => s.preflight?.state === 'failed'), false, 'superseded v2 failure must not push failed')
    assert.equal(box.lines.slice(warnsBefore).some(l => l.level === 'warn' && /old v2/.test(String(l.data?.error || l.message))), false)
  }

  // 2. Old install finishing an in-flight turn must NOT clear the new install's real preflight failure.
  {
    const box = sandbox(t)
    const cli = installCli(join(box.dir, 'opt', 'kimi'), '1.0.0')
    const adapter = box.adapter(kimi, { INFINITE_CODE_KIMI_BIN: cli })
    await adapter.createSession({ sessionId: 'long', cwd: box.dir, mcpServers: [] })
    const oldPid = adapter.pid
    const turnGate = createFileGate(box.dir, 'turn-k236')
    const inFlight = say(adapter, 'long', `${turnGate.promptTokens} work`)
    await turnGate.waitReady({ label: 'old turn to start' })

    installCli(cli, '2.0.0', { FAKE_ACP_INIT_ERROR: 'Authentication required (v2 broken)' })
    assert.equal(adapter.checkInstall(), true)
    await until(() => adapter.followStatus().preflight?.state === 'failed', 'v2 preflight failed')

    turnGate.release()
    const done = await inFlight
    assert.deepEqual([done.stopReason, done.version, done.pid], ['end_turn', '1.0.0', oldPid])
    await until(() => !alive(oldPid), 'old process to exit')
    await until(() => adapter.followStatus().draining.length === 0, 'old instance to drop')
    assert.equal(adapter.followStatus().preflight.state, 'failed')
    assert.match(adapter.followStatus().preflight.error, /v2 broken/)
  }

  // 3. Same-install stale preflight rejection arriving AFTER a concurrent start() succeeded must not overwrite ok.
  {
    const box = sandbox(t)
    const cli = installCli(join(box.dir, 'opt', 'kimi'), '1.0.0')
    let created = 0
    const slowPreflight = Promise.withResolvers()
    const fakeManifest = plainManifest(cli)
    const adapter = createFollowingAcpAdapter({
      manifest: fakeManifest,
      cwd: box.dir,
      log: box.log,
      home: box.dir,
      env: { PATH: `${box.bin}:/usr/bin:/bin`, HOME: box.dir },
      resolveManifest: m => ({ id: m.id, engine: 'plain', env: {}, envAllowlist: null }),
      createInstance: () => {
        const idx = ++created
        let starts = 0
        let info = null
        let retired = false
        return {
          id: fakeManifest.id,
          manifest: fakeManifest,
          get agentInfo() { return retired ? null : info },
          get models() { return [] },
          get catalogSeq() { return 0 },
          get pid() { return retired ? null : 1000 + idx },
          health: () => ({ state: info ? 'available' : 'unknown', reason: '', stage: '', at: 0 }),
          onUpdate: () => () => {},
          onStopChange: () => () => {},
          onCatalog: () => () => {},
          supersede() { retired = true },
          releaseIdleSessions: () => [],
          adoptSession: () => false,
          quiescent: () => true,
          holdsNothing: () => true,
          sessionCount: () => 0,
          stopCount: () => 0,
          retireProcess: async () => true,
          dispose: async () => {},
          start() {
            starts += 1
            if (idx === 2 && starts === 1) return slowPreflight.promise
            info = { name: 'fake', version: `${idx}.0.0` }
            return Promise.resolve(info)
          },
        }
      },
    })
    t.after(() => adapter.dispose())
    await adapter.start()
    installCli(cli, '2.0.0')
    assert.equal(adapter.checkInstall(), true)
    assert.equal(adapter.followStatus().preflight.state, 'pending')

    // Concurrent start() succeeds before the stale preflight call settles.
    const ok = await adapter.start()
    assert.equal(ok.version, '2.0.0')
    assert.equal(adapter.followStatus().preflight.state, 'ok')

    slowPreflight.reject(new Error('stale preflight failure'))
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual([adapter.followStatus().preflight.state, adapter.followStatus().preflight.error], ['ok', ''])

    // Once preflight is ok, a later start() failure on the same install does NOT regress preflight back to failed.
    installCli(cli, '3.0.0')
    assert.equal(adapter.checkInstall(), true)
    await until(() => adapter.followStatus().preflight?.state === 'ok', 'v3 preflight ok')
  }

  // 4. Independent guards:
  //    a) once preflight is ok, a later start() failure does not turn preflight back to failed;
  //    b) stale preflight rejection (E1) cannot overwrite a newer start() failure reason (E2);
  //    c) superseded install's late start() success cannot log recovery or emit follow while current failed.
  {
    const box = sandbox(t)
    const cli = installCli(join(box.dir, 'opt', 'kimi'), '1.0.0')
    let created = 0
    const v2SlowPreflight = Promise.withResolvers()
    const v2LateRecover = Promise.withResolvers()
    let failV4Later = false
    const fakeManifest = plainManifest(cli)
    const adapter = createFollowingAcpAdapter({
      manifest: fakeManifest,
      cwd: box.dir,
      log: box.log,
      home: box.dir,
      env: { PATH: `${box.bin}:/usr/bin:/bin`, HOME: box.dir },
      resolveManifest: m => ({ id: m.id, engine: 'plain', env: {}, envAllowlist: null }),
      createInstance: () => {
        const idx = ++created
        let starts = 0
        let info = null
        let retired = false
        return {
          id: fakeManifest.id,
          manifest: fakeManifest,
          get agentInfo() { return retired ? null : info },
          get models() { return [] },
          get catalogSeq() { return 0 },
          get pid() { return retired ? null : 2000 + idx },
          health: () => ({ state: info ? 'available' : 'error', reason: '', stage: 'initialize', at: 0 }),
          onUpdate: () => () => {},
          onStopChange: () => () => {},
          onCatalog: () => () => {},
          supersede() { retired = true },
          releaseIdleSessions: () => [],
          adoptSession: () => false,
          quiescent: () => true,
          holdsNothing: () => true,
          sessionCount: () => 0,
          stopCount: () => 0,
          retireProcess: async () => true,
          dispose: async () => {},
          start() {
            starts += 1
            if (idx === 2 && starts === 1) return v2SlowPreflight.promise
            if (idx === 2 && starts === 2) return Promise.reject(new Error('newer start failure E2'))
            if (idx === 2 && starts === 3) return v2LateRecover.promise
            if (idx === 3) return Promise.reject(new Error('v3 broken'))
            if (idx === 4 && failV4Later) return Promise.reject(new Error('later runtime crash'))
            info = { name: 'fake', version: `${idx}.0.0` }
            return Promise.resolve(info)
          },
        }
      },
    })
    t.after(() => adapter.dispose())
    await adapter.start()

    // v2: slow preflight (E1) is superseded in error sequence by concurrent start() failing with E2.
    installCli(cli, '2.0.0')
    assert.equal(adapter.checkInstall(), true)
    await assert.rejects(adapter.start(), /newer start failure E2/)
    assert.deepEqual([adapter.followStatus().preflight.state, adapter.followStatus().preflight.error], ['failed', 'newer start failure E2'])
    v2SlowPreflight.reject(new Error('stale preflight E1'))
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(adapter.followStatus().preflight.error, 'newer start failure E2', 'stale preflight error must not overwrite newer error')

    // v2 starts a slow recovery call, then v3 replaces v2 and fails preflight; v2's late recovery must be ignored.
    const lateRecoverCall = adapter.start()
    installCli(cli, '3.0.0')
    assert.equal(adapter.checkInstall(), true)
    await until(() => adapter.followStatus().preflight?.state === 'failed' && /v3 broken/.test(adapter.followStatus().preflight.error), 'v3 preflight failed')
    const followsBeforeLate = []
    adapter.onFollow(s => followsBeforeLate.push(s))
    const logsBeforeLate = box.lines.length
    v2LateRecover.resolve({ name: 'fake', version: '2.0.0' })
    await lateRecoverCall
    await until(() => adapter.followStatus().draining.length === 0, 'v2 to drain after late recovery')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(adapter.followStatus().preflight.state, 'failed')
    assert.equal(followsBeforeLate.length, 1, 'only draining->empty emits follow; superseded late recovery emits none')
    assert.deepEqual(followsBeforeLate[0].draining, [])
    assert.equal(box.lines.slice(logsBeforeLate).some(l => /recovered \(start\)/.test(l.message)), false)

    // v4 succeeds preflight, then a later start() failure does not regress preflight from ok to failed.
    installCli(cli, '4.0.0')
    assert.equal(adapter.checkInstall(), true)
    await until(() => adapter.followStatus().preflight?.state === 'ok', 'v4 preflight ok')
    failV4Later = true
    await assert.rejects(adapter.start(), /later runtime crash/)
    assert.deepEqual([adapter.followStatus().preflight.state, adapter.followStatus().preflight.error], ['ok', ''])
  }
})

test('#229 #236 kernel get-state, core.harnesses.updated, probe-harness and discovery stay in sync across preflight failure and same-install recovery', { skip: !posix }, async t => {
  clearCliVersionCache()
  const box = sandbox(t)
  const httpCaps = { FAKE_ACP_CAPS: JSON.stringify({ loadSession: false, sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true } }) }
  const cli = installCli(join(box.dir, 'opt', 'kimi'), '1.0.0', httpCaps)
  const authGate = join(box.dir, 'need-auth')
  withProcessEnv(t, { INFINITE_CODE_KIMI_BIN: cli })
  const env = { PATH: `${box.bin}:/usr/bin:/bin`, HOME: box.dir, INFINITE_CODE_KIMI_BIN: cli }
  const adapter = box.adapter(kimi, env)
  const events = []
  let clockSkew = -2000
  let discoveryResult = { ok: true, state: 'available', stage: 'discovery', models: [{ id: 'm1' }] }
  const core = createCoreEngine({
    dataDir: join(box.dir, 'data'), workspaceDir: box.dir, harnessAutoProbe: false, adapters: { kimi: adapter }, log: box.log,
    registry: { list: () => [kimi], get: id => (id === kimi.id ? kimi : null), byEngine: e => (e === 'kimi' ? kimi : null) },
    emitEvent: (type, payload) => events.push({ type, payload }),
    clock: () => Date.now() + clockSkew,
    discoveryEnv: env, discoveryHome: box.dir,
    discoverHarnessFn: async () => discoveryResult,
  })
  t.after(() => core.dispose())

  const harnessRow = async () => (await core.dispatchRpc('get-state')).harnesses[0]
  await adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
  assert.equal((await say(adapter, 's', 'one')).version, '1.0.0')

  // Upgrade to v2 with auth error: preflight fails and UI notes show preflight-failed.
  fs.writeFileSync(authGate, 'Authentication required: run `kimi login` first')
  installCli(cli, '2.0.0', { ...httpCaps, FAKE_ACP_INIT_ERROR_FILE: authGate })
  await core.dispatchRpc('refresh-harnesses', { id: 'kimi-acp', force: false })
  await until(async () => (await harnessRow()).status.follow.preflight?.state === 'failed', 'v2 preflight failed in get-state')
  assert.ok(harnessFollowNotes(await harnessRow()).some(n => n.key === 'preflight-failed'))

  // While still broken, probe-harness keeps preflight failed.
  const stillBroken = await core.dispatchRpc('probe-harness', { id: 'kimi-acp' })
  assert.equal(stillBroken.status.follow.preflight.state, 'failed')
  assert.ok(harnessFollowNotes(await harnessRow()).some(n => n.key === 'preflight-failed'))

  // Fix auth without changing binary, then probe-harness: clears failed -> ok and pushes core.harnesses.updated.
  fs.rmSync(authGate)
  const beforeProbe = events.length
  const probed = await core.dispatchRpc('probe-harness', { id: 'kimi-acp' })
  assert.equal(probed.status.state, 'available')
  assert.deepEqual([probed.status.follow.switches, probed.status.follow.preflight.state, probed.status.follow.preflight.error], [1, 'ok', ''])
  assert.ok(events.slice(beforeProbe).some(e => e.type === 'core.harnesses.updated' && e.payload.harnesses[0].status.follow.preflight?.state === 'ok'))
  const recoveredRow = await harnessRow()
  assert.equal(harnessFollowNotes(recoveredRow).some(n => n.key === 'preflight-failed'), false)
  assert.ok(harnessFollowNotes(recoveredRow).some(n => n.key === 'switched'))

  // Upgrade to v3 with auth error, then test discovery probe sync:
  //   a) discovery falsely optimistic while CLI still fails -> retry start() fails, preflight stays failed, status stays needs-auth;
  //   b) auth actually fixed + discovery probe succeeds -> retry start() succeeds, preflight clears and pushes event.
  fs.writeFileSync(authGate, 'Authentication required: run `kimi login` first')
  clockSkew = -1500
  discoveryResult = { ok: false, state: 'needs-auth', reason: 'Authentication required', stage: 'discovery', models: [] }
  installCli(cli, '3.0.0', { ...httpCaps, FAKE_ACP_INIT_ERROR_FILE: authGate })
  await core.dispatchRpc('refresh-harnesses', { id: 'kimi-acp', force: true })
  await until(async () => (await harnessRow()).status.follow.preflight?.state === 'failed', 'v3 preflight failed')

  const v3FailedAt = (await harnessRow()).status.checkedAt
  clockSkew = 0
  await until(() => Date.now() > v3FailedAt, 'clock past v3 preflight timestamp')
  discoveryResult = { ok: true, state: 'available', stage: 'discovery', models: [{ id: 'm3-optimistic' }] }
  const beforeFalseGreen = events.length
  await core.dispatchRpc('refresh-harnesses', { id: 'kimi-acp', force: true })
  await until(async () => (await harnessRow()).status.state === 'needs-auth', 'false-green discovery overridden by failed start')
  assert.equal((await harnessRow()).status.follow.preflight.state, 'failed')
  await until(() => events.slice(beforeFalseGreen).some(e => e.type === 'core.harnesses.updated' && e.payload.harnesses[0].status.state === 'needs-auth'), 'false-green override pushed via SSE')

  fs.rmSync(authGate)
  clockSkew = 2000
  discoveryResult = { ok: true, state: 'available', stage: 'discovery', models: [{ id: 'm3-ready' }] }
  const beforeDisc = events.length
  await core.dispatchRpc('refresh-harnesses', { id: 'kimi-acp', force: true })
  await until(async () => (await harnessRow()).status.follow.preflight?.state === 'ok', 'discovery-triggered start recovery')
  assert.equal((await harnessRow()).status.follow.switches, 2)
  assert.ok(events.slice(beforeDisc).some(e => e.type === 'core.harnesses.updated' && e.payload.harnesses[0].status.follow.preflight?.state === 'ok'))
})

test('#229 #236 multi-engine recovery: claude-acp companion and hermes-acp multi-profile isolation', { skip: !posix }, async t => {
  // 1. claude-acp companion wrapper recovers without changing the companion CLI file.
  {
    const box = sandbox(t)
    installNpx(box.bin)
    const cli = installCli(join(box.dir, 'opt', 'claude'), '2.1.100')
    const authGate = join(box.dir, 'claude-auth')
    const adapter = box.adapter(claude, {
      INFINITE_CODE_CLAUDE_BIN: cli,
      FAKE_ACP_VERSION_ENV: 'CLAUDE_CODE_EXECUTABLE',
      FAKE_ACP_INIT_ERROR_FILE: authGate,
    })
    await adapter.createSession({ sessionId: 's', cwd: box.dir, mcpServers: [] })
    assert.equal((await say(adapter, 's', 'one')).version, '2.1.100')

    fs.writeFileSync(authGate, 'Authentication required: claude login')
    installCli(cli, '2.1.101')
    assert.equal(adapter.checkInstall(), true)
    await until(() => adapter.followStatus().preflight?.state === 'failed', 'claude preflight failed')

    fs.rmSync(authGate)
    const info = await adapter.start()
    assert.equal(info.version, '2.1.101')
    assert.deepEqual([adapter.followStatus().switches, adapter.followStatus().preflight.state, adapter.followStatus().preflight.error], [1, 'ok', ''])
  }

  // 2. hermes-acp multi-profile: named profile alpha succeeding must NOT clear default profile's failed preflight;
  //    default profile recovering clears followStatus().preflight and notifies onFollow.
  {
    const box = sandbox(t)
    const defaultHome = join(box.dir, 'hermes-home')
    const alphaHome = join(defaultHome, 'profiles', 'alpha')
    fs.mkdirSync(alphaHome, { recursive: true })
    fs.writeFileSync(join(defaultHome, 'config.yaml'), 'model:\n  default: root-m1\n')
    fs.writeFileSync(join(alphaHome, 'config.yaml'), 'model:\n  default: alpha-m1\n')
    const cli = join(box.dir, 'opt', 'hermes')
    const installHermes = version => {
      fs.mkdirSync(join(cli, '..'), { recursive: true })
      fs.writeFileSync(`${cli}.next`, `#!/bin/sh
# version: ${version}
export FAKE_ACP_VERSION='${version}'
export FAKE_ACP_INIT_ERROR_FILE="$HERMES_HOME/.need-auth"
exec "${process.execPath}" "${AGENT}" "$@"
`, { mode: 0o755 })
      fs.renameSync(`${cli}.next`, cli)
    }
    installHermes('1.0.0')
    withProcessEnv(t, { HERMES_HOME: defaultHome, INFINITE_CODE_HERMES_BIN: cli })
    const adapter = box.adapter(hermes, { HERMES_HOME: defaultHome, INFINITE_CODE_HERMES_BIN: cli })
    await adapter.createSession({ sessionId: 'def-s', cwd: box.dir, mcpServers: [], modelConfig: { harness: 'hermes-acp', profile: '' } })
    await adapter.createSession({ sessionId: 'alpha-s', cwd: box.dir, mcpServers: [], modelConfig: { harness: 'hermes-acp', profile: 'alpha' } })
    assert.equal((await say(adapter, 'def-s', 'one')).version, '1.0.0')
    assert.equal((await say(adapter, 'alpha-s', 'one')).version, '1.0.0')

    const defaultGate = join(defaultHome, '.need-auth')
    fs.writeFileSync(defaultGate, 'Authentication required: default profile')
    installHermes('2.0.0')
    assert.equal(adapter.checkHermesInstall(), true)
    await until(() => adapter.followStatus().preflight?.state === 'failed', 'hermes default preflight failed')

    // Named profile alpha works on 2.0.0, but default profile is still broken.
    await adapter.createSession({ sessionId: 'alpha-s', cwd: box.dir, mcpServers: [], modelConfig: { harness: 'hermes-acp', profile: 'alpha' } })
    assert.equal((await say(adapter, 'alpha-s', 'two')).version, '2.0.0')
    assert.equal(adapter.followStatus().preflight.state, 'failed', 'alpha succeeding must not clear default failure')

    // Default profile recovers without replacing binary.
    const follows = []
    adapter.onFollow(s => follows.push(s))
    fs.rmSync(defaultGate)
    const info = await adapter.start()
    assert.equal(info.version, '2.0.0')
    assert.deepEqual([adapter.followStatus().switches, adapter.followStatus().preflight.state, adapter.followStatus().preflight.error], [1, 'ok', ''])
    assert.ok(follows.some(s => s.preflight?.state === 'ok'))
  }
})
