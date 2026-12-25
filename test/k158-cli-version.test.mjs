// @tier integration @area engine
// #158 Installed version of launch-only harness CLIs (status.installedVersion): one background `--version` per binary
// identity, never a session, never the manifest record or an old binary's answer; npx/uvx pins and Hermes untouched.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { harnessStatus } from '../src/harness/status.mjs'
import {
  CLI_VERSION_RETRY_MS, clearCliVersionCache, cliCompanionVersionTarget, cliInstallVersion, cliVersionTarget, parseCliVersion, refreshCliVersions, requestCliVersion,
} from '../src/harness/cli-version.mjs'
import { harnessVersionLabel } from '../frontend/src/lib/harness-matrix.js'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'
import { createFileGate, waitUntil } from './helpers/deterministic.mjs'

const posix = process.platform !== 'win32'
const registry = createHarnessRegistry({ log: {} })
const kimi = registry.get('kimi-acp') // ACP, launch-only
const cursor = registry.get('cursor-cli') // stream-json, launch-only
const claude = registry.get('claude-acp') // npx pin
const dsh = registry.get('dsh-acp') // npx pin a native dsh replaces
const hermes = registry.get('hermes-acp') // install stamp (#129)

// A fake CLI: counts every run in `<path>.runs`, then runs `body` (sh). Replaced like an installer does (new file
// renamed over the old one), so a copy still running keeps its own inode.
function fakeCli(path, body) {
  const next = `${path}.next`
  writeFileSync(next, `#!/bin/sh\necho run >> "${path}.runs"\n${body}\n`, { mode: 0o755 })
  renameSync(next, path)
  return path
}
const runs = path => existsSync(`${path}.runs`) ? readFileSync(`${path}.runs`, 'utf8').split('\n').filter(Boolean).length : 0
const row = (manifest, status) => ({ version: manifest.version, status })
const statusOf = (manifest, env, PATH) => harnessStatus({ manifest, adapter: null, env, PATH })
const until = (check, ms = 8000) => waitUntil(check, { timeoutMs: ms, intervalMs: 25, label: 'k158 condition' })

test('#158 parseCliVersion: the first semantic version of the answer, else nothing', () => {
  assert.equal(parseCliVersion('2.10.1\n'), '2.10.1')
  assert.equal(parseCliVersion('devin 3000.17.16 (fd34b432f577)\n'), '3000.17.16')
  assert.equal(parseCliVersion('2026.12.10-878bda3\n'), '2026.12.10-878bda3')
  assert.equal(parseCliVersion('0.0.1796918443-g16645f (released 2026-12-01)\n'), '0.0.1796918443-g16645f')
  assert.equal(parseCliVersion('agy v1.5.31\n'), '1.5.31')
  assert.equal(parseCliVersion('\x1b[32m0.3.0-rc.2\x1b[0m\n'), '0.3.0-rc.2')
  assert.equal(parseCliVersion('version 1.2.3.'), '1.2.3')
  assert.equal(parseCliVersion('', 'kimi, version 2.10.1\n'), '2.10.1', 'stderr when stdout has none')
  for (const none of ['usage: kimi [options]\n', 'build 1.2\n', '1.2.3.4\n', 'x1.2.3\n', '']) assert.equal(parseCliVersion(none), '', JSON.stringify(none))
})

test('#158 launch-only status: the binary\'s own version first, manifest fallback while unknown, one read per binary', { skip: !posix }, async () => {
  clearCliVersionCache()
  const dir = makeTempRoot('ic-k158-')
  try {
    const kimiBin = fakeCli(join(dir, 'kimi'), 'echo 2.10.1')
    const cursorBin = fakeCli(join(dir, 'cursor-agent'), 'echo 2026.12.17-abcdef1')
    const env = { INFINITE_CODE_KIMI_BIN: kimiBin, INFINITE_CODE_CURSOR_BIN: cursorBin }
    const empty = join(dir, 'empty')
    mkdirSync(empty)
    for (const [manifest, bin, version] of [[kimi, kimiBin, '2.10.1'], [cursor, cursorBin, '2026.12.17-abcdef1']]) {
      const before = statusOf(manifest, env, empty)
      assert.equal(before.via, 'launch')
      assert.equal(before.installedVersion, '', 'nothing read yet: unknown, never the manifest value')
      assert.equal(harnessVersionLabel(row(manifest, before)), `清单版本 v${manifest.version}`)
      assert.equal(runs(bin), 0, 'a status read never spawns')
      const target = cliVersionTarget(manifest, before)
      assert.deepEqual(target, { id: manifest.id, path: bin, args: ['--version'] })
      const read = requestCliVersion(target.id, target.path, { args: target.args })
      assert.equal(requestCliVersion(target.id, target.path, { args: target.args }), null, 'one read in flight per binary')
      assert.equal(await read, true)
      const after = statusOf(manifest, env, empty)
      assert.equal(after.installedVersion, version)
      assert.equal(harnessVersionLabel(row(manifest, after)), `v${version}`)
      assert.equal(requestCliVersion(target.id, target.path, { args: target.args }), null, 'known binary: no second spawn')
      assert.equal(runs(bin), 1)
    }

    // An upgrade replaces the binary: its predecessor's version disappears at once, the new one is read.
    fakeCli(kimiBin, 'echo 2.11.0')
    assert.equal(statusOf(kimi, env, empty).installedVersion, '')
    assert.equal(harnessVersionLabel(row(kimi, statusOf(kimi, env, empty))), '清单版本 v2.6.3')
    assert.equal(await requestCliVersion('kimi-acp', kimiBin), true)
    assert.equal(statusOf(kimi, env, empty).installedVersion, '2.11.0')

    // A manual refresh reads again but keeps showing an unchanged binary's version until the answer.
    refreshCliVersions('cursor-cli')
    assert.equal(requestCliVersion('kimi-acp', kimiBin), null, 'refreshing another harness leaves this one alone')
    refreshCliVersions('kimi-acp')
    assert.equal(cliInstallVersion('kimi-acp', kimiBin), '2.11.0')
    const reread = requestCliVersion('kimi-acp', kimiBin)
    assert.equal(cliInstallVersion('kimi-acp', kimiBin), '2.11.0', 'stale-while-revalidate')
    assert.equal(await reread, false, 'same answer: nothing changed')
    assert.equal(runs(kimiBin), 3)
    refreshCliVersions()
    const last = requestCliVersion('cursor-cli', cursorBin)
    assert.notEqual(last, null, 'refresh of all harnesses')
    await last // the CLI writes into `dir`, which is removed next
  } finally {
    clearCliVersionCache()
    removeTempRoot(dir)
  }
})

test('#158 failed reads: no version, no old version, no respawn per list; retried later', { skip: !posix }, async () => {
  clearCliVersionCache()
  const dir = makeTempRoot('ic-k158-')
  try {
    const bin = fakeCli(join(dir, 'kimi'), 'echo 2.10.1')
    assert.equal(await requestCliVersion('kimi-acp', bin), true)
    assert.equal(cliInstallVersion('kimi-acp', bin), '2.10.1')

    // The new build exits non-zero: '' for it, never 2.10.1, and listing again does not spawn it again.
    fakeCli(bin, 'echo 2.12.0; exit 3')
    let clock = 1_000
    const now = () => clock
    assert.equal(await requestCliVersion('kimi-acp', bin, { now }), false)
    assert.equal(cliInstallVersion('kimi-acp', bin), '')
    assert.equal(requestCliVersion('kimi-acp', bin, { now }), null)
    assert.equal(runs(bin), 2)
    clock += CLI_VERSION_RETRY_MS
    assert.equal(await requestCliVersion('kimi-acp', bin, { now }), false, 'retried after the retry window, still nothing')
    assert.equal(runs(bin), 3)

    // A CLI that reads stdin before answering gets EOF, not a wait until the timeout.
    // Keep the default CLI_VERSION_TIMEOUT_MS (6s) so parallel macOS Gatekeeper execve scans under multi-worktree
    // stress do not falsely time out; a broken open stdin still blocks indefinitely until timeout.
    fakeCli(bin, 'read line; echo 2.15.0')
    assert.equal(await requestCliVersion('kimi-acp', bin), true)
    assert.equal(cliInstallVersion('kimi-acp', bin), '2.15.0')

    // No version in the answer, or no answer at all: unknown.
    fakeCli(bin, 'echo "usage: kimi [options]"')
    assert.equal(await requestCliVersion('kimi-acp', bin), false)
    assert.equal(cliInstallVersion('kimi-acp', bin), '')
    fakeCli(bin, 'exec sleep 30')
    const started = Date.now()
    assert.equal(await requestCliVersion('kimi-acp', bin, { timeoutMs: 300 }), false)
    assert.ok(Date.now() - started < 5000, 'a hung CLI is killed at the timeout')
    assert.equal(cliInstallVersion('kimi-acp', bin), '')

    // The binary is replaced while it is being read: that answer belongs to neither build.
    // Handshake via file gate so parallel CPU load cannot race spawn vs replace vs exit.
    const replaceGate = createFileGate(dir, 'replace')
    fakeCli(bin, replaceGate.shWait('echo 2.13.0'))
    const read = requestCliVersion('kimi-acp', bin)
    await replaceGate.waitReady({ label: 'old binary started' })
    fakeCli(bin, 'echo 2.14.0')
    replaceGate.release()
    assert.equal(await read, false)
    assert.equal(cliInstallVersion('kimi-acp', bin), '')
    assert.equal(await requestCliVersion('kimi-acp', bin), true)
    assert.equal(cliInstallVersion('kimi-acp', bin), '2.14.0')
  } finally {
    clearCliVersionCache()
    removeTempRoot(dir)
  }
})

test('#158 npx/uvx pins keep the manifest version; dsh run natively shows the native build; Hermes stays on its stamp', { skip: !posix }, async () => {
  clearCliVersionCache()
  const dir = makeTempRoot('ic-k158-')
  try {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    fakeCli(join(bin, 'npx'), 'echo 10.9.0')
    const claudeBin = fakeCli(join(dir, 'claude'), 'echo 2.1.0')
    // Before #229 (and with INFINITE_CODE_FOLLOW_LOCAL=0) the wrapper runs the Claude Code bundled with its pin.
    const legacy = statusOf(claude, { INFINITE_CODE_CLAUDE_BIN: claudeBin, INFINITE_CODE_FOLLOW_LOCAL: '0' }, bin)
    assert.equal(legacy.via, 'npx')
    assert.equal(legacy.installed, true)
    assert.equal('installedVersion' in legacy, false, 'the native claude CLI is not what the bare npx pin runs')
    assert.equal(legacy.follow.enabled, false)
    assert.equal(cliVersionTarget(claude, legacy), null)
    assert.equal(cliCompanionVersionTarget(claude, legacy), null)
    assert.equal(harnessVersionLabel(row(claude, legacy)), `清单版本 v${claude.version}`)
    // #229 The pinned wrapper is told to run the claude installed on this host: that CLI's version is the installed
    // one (read in the background like any other), the wrapper's pin is the adapter version.
    const pinned = statusOf(claude, { INFINITE_CODE_CLAUDE_BIN: claudeBin }, bin)
    assert.equal(pinned.via, 'npx')
    assert.equal(pinned.installed, true)
    assert.equal(pinned.installedVersion, '')
    assert.equal(pinned.adapterVersion, claude.version)
    assert.deepEqual(pinned.follow, { enabled: true, source: 'pin', pinnedVersion: claude.version,
      companion: { env: 'CLAUDE_CODE_EXECUTABLE', path: claudeBin, explicit: false, version: '' } })
    assert.equal(cliVersionTarget(claude, pinned), null)
    const companion = cliCompanionVersionTarget(claude, pinned)
    assert.deepEqual(companion, { id: 'claude-acp#companion', path: claudeBin, args: ['--version'] })
    assert.equal(harnessVersionLabel(row(claude, pinned)), `清单版本 v${claude.version}`, 'until the local CLI answered')
    assert.equal(await requestCliVersion(companion.id, companion.path), true)
    const read = statusOf(claude, { INFINITE_CODE_CLAUDE_BIN: claudeBin }, bin)
    assert.equal(read.installedVersion, '2.1.0')
    assert.equal(read.follow.companion.version, '2.1.0')
    assert.equal(harnessVersionLabel(row(claude, read)), 'v2.1.0')
    // A manual refresh of the harness re-reads its companion too; an explicit variable is the user's own choice.
    refreshCliVersions('claude-acp')
    const reread = requestCliVersion(companion.id, companion.path)
    assert.ok(reread, 'refresh starts a new read of the companion')
    await reread // the CLI writes into `dir`, which is removed at the end
    const other = fakeCli(join(dir, 'claude-other'), 'echo 2.2.0')
    const explicit = statusOf(claude, { INFINITE_CODE_CLAUDE_BIN: claudeBin, CLAUDE_CODE_EXECUTABLE: other }, bin)
    assert.deepEqual(explicit.follow.companion, { env: 'CLAUDE_CODE_EXECUTABLE', path: other, explicit: true, version: '' })

    const dshBin = fakeCli(join(dir, 'dsh'), 'echo 0.3.0-rc.2')
    const native = statusOf(dsh, { INFINITE_CODE_DSH_BIN: dshBin }, bin)
    assert.equal(native.via, 'launch', 'a native dsh replaces the npx pin at launch')
    const target = cliVersionTarget(dsh, native)
    assert.deepEqual(target, { id: 'dsh-acp', path: dshBin, args: ['--version'] })
    assert.equal(await requestCliVersion(target.id, target.path), true)
    assert.equal(harnessVersionLabel(row(dsh, statusOf(dsh, { INFINITE_CODE_DSH_BIN: dshBin }, bin))), 'v0.3.0-rc.2')

    const marker = join(dir, 'hermes-executed')
    const hermesBin = join(dir, 'hermes')
    writeFileSync(hermesBin, `#!/bin/sh\ntouch "${marker}"\necho 9.9.9\n`, { mode: 0o755 })
    const h = statusOf(hermes, { INFINITE_CODE_HERMES_BIN: hermesBin }, bin)
    assert.equal(h.via, 'launch')
    assert.equal(h.installedVersion, '', 'no install stamp: unknown (#129), not `hermes --version`')
    assert.equal(cliVersionTarget(hermes, h), null)
    assert.equal(existsSync(marker), false)
  } finally {
    clearCliVersionCache()
    removeTempRoot(dir)
  }
})

// get-state through the kernel: the rows ask for the reads (gated like the catalog probes), an answer re-sends the
// matrix, listing again never respawns, a refresh re-reads while showing the known version.
async function withKernel({ harnessAutoProbe }, fn) {
  clearCliVersionCache()
  const dir = makeTempRoot('ic-k158-core-')
  const keys = ['INFINITE_CODE_KIMI_BIN', 'INFINITE_CODE_CURSOR_BIN', 'INFINITE_CODE_CLAUDE_BIN', 'INFINITE_CODE_HERMES_BIN']
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]))
  let core
  let releaseCatalog = () => {}
  try {
    const bins = {
      kimi: fakeCli(join(dir, 'kimi'), 'echo 2.10.1'),
      cursor: fakeCli(join(dir, 'cursor-agent'), 'echo 2026.12.17-abcdef1'),
      claude: fakeCli(join(dir, 'claude'), 'echo 2.1.0'),
    }
    const tree = join(dir, 'hermes-agent')
    mkdirSync(join(tree, '.hermes', 'bin'), { recursive: true })
    bins.hermes = fakeCli(join(tree, '.hermes', 'bin', 'hermes'), 'echo 9.9.9')
    writeFileSync(join(tree, 'install-stamp.json'), JSON.stringify({ displayVersion: '1.0.4' }))
    const env = { INFINITE_CODE_KIMI_BIN: bins.kimi, INFINITE_CODE_CURSOR_BIN: bins.cursor, INFINITE_CODE_CLAUDE_BIN: bins.claude, INFINITE_CODE_HERMES_BIN: bins.hermes }
    Object.assign(process.env, env)
    const manifests = [kimi, cursor, claude, hermes]
    const events = []
    // The catalog probes (which also re-send the matrix when they finish) wait until the test lets them go, so an
    // update seen before that can only come from a version read.
    const catalogGate = new Promise(resolve => { releaseCatalog = resolve })
    core = createCoreEngine({
      dataDir: join(dir, 'data'), workspaceDir: dir, harnessAutoProbe, adapters: {}, log: { info() {}, warn() {}, error() {}, debug() {} },
      registry: { list: () => manifests, get: id => manifests.find(m => m.id === id) || null, byEngine: e => manifests.find(m => m._meta['infinite-code'].engine === e) || null },
      discoverHarnessFn: async () => { await catalogGate; return { ok: true, state: 'unknown', stage: 'version', models: [] } },
      discoveryEnv: { PATH: process.env.PATH, ...env }, discoveryHome: dir,
      emitEvent: (type, payload) => events.push({ type, payload }),
    })
    const rows = async () => Object.fromEntries((await core.dispatchRpc('get-state')).harnesses.map(h => [h.id, h]))
    await fn({ core, rows, bins, events, releaseCatalog })
  } finally {
    releaseCatalog()
    await core?.dispose()
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    clearCliVersionCache()
    removeTempRoot(dir)
  }
}

test('#158 get-state: launch-only rows get the installed version in the background, a wrapper its local CLI (#229); Hermes is never run', { skip: !posix }, async () => {
  await withKernel({ harnessAutoProbe: true }, async ({ core, rows, bins, events, releaseCatalog }) => {
    const first = await rows()
    assert.equal(harnessVersionLabel(first['kimi-acp']), '清单版本 v2.6.3', 'unknown until the read answers')
    assert.equal(harnessVersionLabel(first['hermes-acp']), 'v1.0.4')
    assert.equal(harnessVersionLabel(first['claude-acp']), `清单版本 v${claude.version}`)
    // The answer re-sends the matrix (no polling needed for the page to show it).
    const sent = (id, version) => events.some(e => e.type === 'core.harnesses.updated' && e.payload.harnessId === id
      && e.payload.harnesses.find(h => h.id === id)?.status.installedVersion === version)
    // #229 The pinned claude wrapper is handed the local claude: that CLI is what runs, so its version is read too.
    await until(() => sent('kimi-acp', '2.10.1') && sent('cursor-cli', '2026.12.17-abcdef1') && sent('claude-acp', '2.1.0'))
    for (let i = 0; i < 3; i++) {
      const now = await rows()
      assert.equal(harnessVersionLabel(now['kimi-acp']), 'v2.10.1')
      assert.equal(harnessVersionLabel(now['cursor-cli']), 'v2026.12.17-abcdef1')
      assert.equal(harnessVersionLabel(now['claude-acp']), 'v2.1.0')
      assert.equal(now['claude-acp'].status.adapterVersion, claude.version, 'the wrapper itself stays on its pin')
      assert.equal(now['kimi-acp'].version, '2.6.3', 'the manifest record stays as it is')
    }
    assert.deepEqual([runs(bins.kimi), runs(bins.cursor), runs(bins.claude)], [1, 1, 1], 'listing never respawns a known binary')

    releaseCatalog() // refresh-harnesses awaits a catalog probe
    const refreshed = await core.dispatchRpc('refresh-harnesses', { id: 'kimi-acp' })
    assert.equal(refreshed.harnesses.find(h => h.id === 'kimi-acp').status.installedVersion, '2.10.1', 'shown while re-read')
    await until(() => runs(bins.kimi) === 2)
    assert.equal(runs(bins.cursor), 1, 'a targeted refresh re-reads only its harness')
    assert.equal((await rows())['kimi-acp'].status.installedVersion, '2.10.1')
    assert.deepEqual([runs(bins.claude), runs(bins.hermes)], [1, 0], 'the wrapper CLI was read once; Hermes: no --version run')
  })
})

test('#158 get-state without the probe gate (--no-engine / --rpc / tests): nothing runs, the manifest fallback stays', { skip: !posix }, async () => {
  await withKernel({ harnessAutoProbe: false }, async ({ rows, bins }) => {
    const first = await rows()
    const again = await rows()
    assert.equal(first['kimi-acp'].status.installedVersion, '')
    assert.equal(harnessVersionLabel(again['kimi-acp']), '清单版本 v2.6.3')
    assert.equal(harnessVersionLabel(again['hermes-acp']), 'v1.0.4', '#129 stamp read needs no gate')
    // Had the rows started a read, its slot would be taken now (a read is started synchronously): no timing involved.
    for (const [id, bin] of [['kimi-acp', bins.kimi], ['cursor-cli', bins.cursor], ['claude-acp#companion', bins.claude]]) {
      const read = requestCliVersion(id, bin)
      assert.notEqual(read, null, `${id}: the kernel started no read`)
      await read
    }
    assert.deepEqual([runs(bins.kimi), runs(bins.cursor), runs(bins.claude), runs(bins.hermes)], [1, 1, 1, 0], 'only the reads above ran')
  })
})
