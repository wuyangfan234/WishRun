// #150 软件工程卫生闭环：安全删除原语（直属子项 / 软链 / 保护路径）、临时目录登记表（归属欺骗 / 存活 pid / 年龄 /
// SIGKILL 残留）、名称规则（渲染锁、npx 缓存、Chromium 单例、手工 scratch 只报告）、备份保留、日志硬上限、孤儿工作树
// （脏树跳过、分支保留），以及卡片终态（合入 / 完成 / 关闭 / 取消 / 丢弃 / 删除）触发清理、活跃卡保护、启动与每日
// 维护 tick 接入、dry-run、配置钳制与并发互斥。全部在隔离临时目录里跑，真 git、真 node:sqlite、真子进程。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
  lutimesSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createCoreEngine, runDeterministicTestGate } from '../src/core/index.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import {
  cleanupCardTemp, createHygieneService, hygieneLayout, LOCK_SCAN_CAP, makeProtection, MTIME_SCAN_CAP, normalizeHygieneConfig, pruneBackups,
  safeRemove, sweepOrphanWorktrees, sweepTemp,
} from '../src/core/hygiene.mjs'
import { capLogFiles, logHygiene, rotateLogFiles } from '../src/core/log-retention.mjs'
import {
  buildCardTempPrefix, canonicalPath, EXCLUDED_TEMP_NAME, inferCardNumberFromPath, isProcessAlive, makeRegisteredTemp,
  OWNED_TEMP_NAME, parseCardNumber, processGroupAlive, readTempRegistry, registerTemp, releaseGoneTemps,
  TEMP_REGISTRY_DIRNAME, tempEntryName, unregisterTemp,
} from '../src/shared/temp-registry.mjs'
import { parseRunWithTempArgs, resolveCardIdentity } from '../scripts/run-with-temp.mjs'
import { freePorts } from './helpers/real-render.mjs'
import {
  runChromeSingletonOutsideProbe, runChromeSingletonProbe, runChromeSingletonRemoveFailureProbe, runChromeSymlinkTempRootsProbe,
} from './helpers/real-render-chromium-probe.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const UID = typeof process.getuid === 'function' ? process.getuid() : 'local'
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid

function mkRoot(t) {
  const root = realpathSync(makeTempRoot('ic-k150-'))
  t.after(() => {
    // A test may leave a read-only dir behind on failure; make it removable first.
    try { execFileSync('chmod', ['-R', 'u+rwx', root], { stdio: 'ignore' }) } catch {}
    rmSync(root, { recursive: true, force: true })
  })
  return root
}

/** Set mtime of `p` and of its top-level entries to now - ms (what the age checks look at). */
function age(p, ms) {
  const at = (Date.now() - ms) / 1000
  try {
    // lutimes: a symlink entry gets its own time (what the sweep's lstat reads), its target is left alone.
    for (const n of readdirSync(p)) { try { lutimesSync(join(p, n), at, at) } catch {} }
  } catch {}
  utimesSync(p, at, at)
}

function dir(p, files = {}, ageMs = 0) {
  mkdirSync(p, { recursive: true })
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(p, name, '..'), { recursive: true })
    writeFileSync(join(p, name), body)
  }
  if (ageMs) age(p, ageMs)
  return p
}

const names = list => list.map(x => x.name).sort()

// An old dir registered by a producer that has exited: the only kind of temp dir the sweep may remove.
function registeredOld(p, files = {}, extra = {}) {
  dir(p, files, 3 * DAY)
  assert.ok(registerTemp({ path: p, kind: 'test-temp', pid: deadPid(), now: Date.now() - DAY, ...extra }), `register ${p}`)
  return p
}

async function waitUntil(fn, ms = 10_000) {
  const deadline = Date.now() + ms
  while (!fn()) {
    if (Date.now() > deadline) return false
    await new Promise(r => setTimeout(r, 20))
  }
  return true
}

// ── 安全删除原语 ─────────────────────────────────────────────────────────────────────────────────────────────────

test('#150 safeRemove: only a non-symlink direct child of the root; links inside are unlinked, never followed; protected paths refused', async t => {
  const root = mkRoot(t)
  const sweep = dir(join(root, 'sweep'))
  const outside = dir(join(root, 'outside'), { 'keep.txt': 'precious' })

  const victim = dir(join(sweep, 'ic-victim-AbC123'), { f: '12345' })
  symlinkSync(outside, join(victim, 'link-to-outside'))
  const r = await safeRemove(victim, { root: sweep })
  assert.equal(r.removed, true)
  assert.ok(r.bytes >= 5)
  assert.equal(existsSync(victim), false)
  assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'precious', 'a symlink inside the tree is not followed')

  symlinkSync(outside, join(sweep, 'ic-link-AbC123'))
  assert.equal((await safeRemove(join(sweep, 'ic-link-AbC123'), { root: sweep })).reason, 'symlink')
  assert.ok(existsSync(join(outside, 'keep.txt')))

  dir(join(sweep, 'a', 'b'))
  assert.equal((await safeRemove(join(sweep, 'a', 'b'), { root: sweep })).reason, 'outside-root', 'nested: not a direct child')
  assert.equal((await safeRemove(outside, { root: sweep })).reason, 'outside-root')
  assert.equal((await safeRemove(sweep, { root: sweep })).reason, 'outside-root', 'the root itself')
  assert.ok(existsSync(join(sweep, 'a', 'b')))

  const holder = dir(join(sweep, 'ic-holder-AbC123', 'data'))
  assert.equal((await safeRemove(join(sweep, 'ic-holder-AbC123'), { root: sweep, protect: makeProtection({ contain: [holder] }) })).reason, 'protected-contains')
  assert.equal((await safeRemove(join(sweep, 'ic-holder-AbC123'), { root: sweep, protect: makeProtection({ inside: [sweep] }) })).reason, 'protected-inside')
  assert.ok(existsSync(holder))

  const dry = dir(join(sweep, 'ic-dry-AbC123'), { x: 'abc' })
  const d = await safeRemove(dry, { root: sweep, dryRun: true })
  assert.deepEqual([d.removed, d.wouldRemove, d.bytes], [false, true, 3])
  assert.ok(existsSync(dry), 'dry run removes nothing')

  writeFileSync(join(sweep, 'ic-file-AbC123'), 'z')
  assert.equal((await safeRemove(join(sweep, 'ic-file-AbC123'), { root: sweep, expect: 'dir' })).reason, 'not-directory')
  assert.equal((await safeRemove(join(sweep, 'nope'), { root: sweep })).reason, 'gone')
})

test('#150 safeRemove failure is reported, never thrown (read-only subtree)', { skip: UID === 0 && 'root ignores permissions' }, async t => {
  const root = mkRoot(t)
  const target = dir(join(root, 'ic-locked-AbC123', 'ro'), { f: 'x' })
  chmodSync(target, 0o500)
  try {
    const r = await safeRemove(join(root, 'ic-locked-AbC123'), { root })
    assert.equal(r.removed, false)
    assert.equal(r.reason, 'remove-failed')
    assert.ok(r.error)
  } finally {
    chmodSync(target, 0o700)
  }
})

// ── 临时目录：登记表与名称规则 ─────────────────────────────────────────────────────────────────────────────────

test('#150 registry: dead producer + old → removed; live pid, fresh, disallowed names, forged claims outside the root and foreign owners are only reported, and a foreign claim is reported as unconfirmed-claim', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const dead = deadPid()
  const oldAt = Date.now() - HOUR
  const reg = (name, extra) => {
    const p = dir(join(temp, name), { f: 'x' })
    assert.ok(registerTemp({ path: p, kind: 'test-temp', pid: dead, now: oldAt, ...extra }))
    return p
  }
  const a = reg('ic-reg-dead-AbC123')
  const b = reg('ic-reg-live-AbC123', { pid: process.pid })
  const c = reg('ic-reg-fresh-AbC123', { now: Date.now() })
  const d = reg('precious-data') // registered, but not an owned temp name
  const e = reg('ic-not-chrome-AbC123', { kind: 'chrome-singleton' })
  const g = reg('ic-gone-AbC123')
  rmSync(g, { recursive: true })
  const regDir = join(temp, TEMP_REGISTRY_DIRNAME)
  const victim = dir(join(root, 'victim'), { 'keep.txt': 'x' })
  writeFileSync(join(regDir, 'forged.json'), JSON.stringify({ v: 1, owner: 'infinite-code', kind: 'test-temp', path: victim, pid: dead, createdAt: 0 }))
  // Old, and explicitly claimed by someone else: neither the claim nor the dir is ours.
  const foreign = dir(join(temp, 'ic-foreign-AbC123'), { f: 'x' }, 3 * DAY)
  writeFileSync(join(regDir, 'foreign.json'), JSON.stringify({ v: 1, owner: 'someone-else', kind: 'test-temp', path: foreign, pid: dead, createdAt: 0 }))
  writeFileSync(join(regDir, 'README'), 'not an entry')

  const res = await sweepTemp({ roots: [temp], now: Date.now(), minAgeMs: DAY, registeredMinAgeMs: 10 * 60 * 1000 })
  assert.deepEqual(names(res.removed), ['ic-reg-dead-AbC123'])
  assert.equal(existsSync(a), false)
  const why = Object.fromEntries(res.skipped.map(s => [s.name, s.reason]))
  assert.equal(why['ic-reg-live-AbC123'], 'active-pid')
  assert.equal(why['ic-reg-fresh-AbC123'], 'fresh')
  assert.equal(why['precious-data'], 'name-not-allowed')
  assert.equal(why['ic-not-chrome-AbC123'], 'name-not-allowed')
  for (const p of [b, c, d, e, victim, foreign]) assert.ok(existsSync(p), `${p} kept`)
  assert.equal(why['ic-foreign-AbC123'], 'unconfirmed-claim', 'a foreign claim: its target is reported, never removed')
  assert.deepEqual(res.registry.invalid.map(i => i.reason).sort(), ['foreign-owner', 'not-an-entry', 'outside-root'])
  assert.equal(res.registry.invalidCount, 3)
  assert.equal(res.registry.dropped, 1, 'entry of an already-gone dir dropped')
  for (const f of ['README', 'forged.json', 'foreign.json']) assert.ok(existsSync(join(regDir, f)), `${f}: reported, never deleted`)
  const left = readTempRegistry(temp).filter(x => x.valid).map(x => x.entry.path).sort()
  assert.deepEqual(left, [b, c, d, e].sort())
})

test('#150 a foreign record that names a dir of the root through a symlink alias (or the unresolved tmpdir form) is still reported as unconfirmed-claim, dry run and real run', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  symlinkSync(temp, join(root, 'alias'))
  const viaLink = dir(join(temp, 'ic-aliased-AbC123'), { f: 'x' }, 3 * DAY)
  const viaTmpdir = dir(join(temp, 'ic-varalias-AbC123'), { f: 'x' }, 3 * DAY)
  const control = registeredOld(join(temp, 'ic-control-AbC123'), { f: 'x' })
  // On macOS os.tmpdir() is /var/folders/…, its real path /private/var/folders/…: a record written with the
  // unresolved form names the same dir through an alias (on Linux the two forms coincide).
  const unresolved = join(tmpdir(), relative(realpathSync(tmpdir()), temp), 'ic-varalias-AbC123')
  const claims = [join(root, 'alias', 'ic-aliased-AbC123'), unresolved]
  claims.forEach((path, i) => writeFileSync(join(temp, TEMP_REGISTRY_DIRNAME, `foreign-${i}.json`),
    JSON.stringify({ v: 1, owner: 'someone-else', kind: 'test-temp', path, pid: deadPid(), createdAt: 0 })))
  for (const dryRun of [true, false]) {
    const res = await sweepTemp({ roots: [temp], minAgeMs: DAY, dryRun })
    assert.deepEqual(names(dryRun ? res.wouldRemove : res.removed), ['ic-control-AbC123'], `dryRun=${dryRun}`)
    const why = Object.fromEntries(res.skipped.map(s => [s.name, s.reason]))
    assert.equal(why['ic-aliased-AbC123'], 'unconfirmed-claim', `dryRun=${dryRun}: symlink alias`)
    assert.equal(why['ic-varalias-AbC123'], 'unconfirmed-claim', `dryRun=${dryRun}: unresolved tmpdir form`)
    assert.ok(existsSync(viaLink) && existsSync(viaTmpdir), `dryRun=${dryRun}: both claimed dirs kept`)
  }
  assert.equal(existsSync(control), false, 'the registered control is removed by the real run')
})

test('#150 multi-holder registry: registering a path again adds holders and never replaces them; any live holder keeps the dir (sweep and card cleanup); malformed holders are only reported', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const dead = deadPid()
  const then = Date.now() - DAY
  const shared = dir(join(temp, 'ic-shared-AbC123'), { f: 'x' }, 3 * DAY)
  assert.ok(registerTemp({ path: shared, kind: 'render-root', pid: dead, todoId: 'td-shared', now: then }), 'the test process that created it (since killed)')
  assert.ok(registerTemp({ path: shared, kind: 'render-root', holders: [{ pid: process.pid, group: false }] }), 'the browser it launched (still running)')
  assert.ok(registerTemp({ path: shared, kind: 'render-root', pid: dead }), 'a later helper registering the same root again')
  const entryOf = path => readTempRegistry(temp).find(e => e.entry?.path === path)
  assert.deepEqual(entryOf(shared).entry.holders, [{ pid: dead, group: false }, { pid: process.pid, group: false }])
  assert.deepEqual([entryOf(shared).entry.createdAt, entryOf(shared).entry.todoId], [then, 'td-shared'], 'the first registration\'s time and card are kept')
  // A live holder written in a shape the registry does not accept: the record is reported, its dir kept (unconfirmed-claim).
  const odd = dir(join(temp, 'ic-oddholders-AbC123'), { f: 'x' }, 3 * DAY)
  const planted = registerTemp({ path: odd, kind: 'test-temp', pid: dead, now: then })
  writeFileSync(planted.file, JSON.stringify({ ...JSON.parse(readFileSync(planted.file, 'utf8')), holders: { pid: process.pid, group: false } }))
  const control = dir(join(temp, 'ic-control-AbC123'), { f: 'x' }, 3 * DAY)
  assert.ok(registerTemp({ path: control, kind: 'test-temp', pid: dead, now: then }))
  for (const dryRun of [true, false]) {
    const res = await sweepTemp({ roots: [temp], minAgeMs: DAY, registeredMinAgeMs: 0, dryRun })
    assert.deepEqual(names(dryRun ? res.wouldRemove : res.removed), ['ic-control-AbC123'], `dryRun=${dryRun}`)
    const why = Object.fromEntries(res.skipped.map(s => [s.name, s.reason]))
    assert.deepEqual(why, { 'ic-shared-AbC123': 'active-pid', 'ic-oddholders-AbC123': 'unconfirmed-claim' }, `dryRun=${dryRun}`)
    assert.deepEqual(res.registry.invalid.map(i => i.reason), ['bad-holders'])
  }
  const card = await cleanupCardTemp({ roots: [temp], todoId: 'td-shared' })
  assert.deepEqual(card.skipped.map(s => [s.name, s.reason]), [['ic-shared-AbC123', 'active-pid']], 'card cleanup checks every holder too')
  assert.ok(existsSync(shared) && existsSync(odd))
  assert.equal(existsSync(control), false)
})

test('#150 a process-group holder keeps its dir while any process of the group runs, even after the group leader exited', { skip: process.platform === 'win32' && 'POSIX process groups' }, async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  // Like Chromium whose main process is gone while a helper of its group still runs.
  const leader = spawn('/bin/sh', ['-c', 'sleep 60 & exit 0'], { detached: true, stdio: 'ignore' })
  const pgid = leader.pid
  t.after(() => { try { process.kill(-pgid, 'SIGKILL') } catch {} })
  await new Promise(r => leader.once('exit', r))
  assert.ok(await waitUntil(() => !isProcessAlive(pgid)), 'the leader is gone')
  assert.equal(processGroupAlive(pgid), true, 'its group still has a member')
  const p = dir(join(temp, 'ic-group-AbC123'), { f: 'x' }, 3 * DAY)
  assert.ok(registerTemp({ path: p, kind: 'render-root', holders: [{ pid: pgid, group: true }], now: Date.now() - DAY }))
  const opts = { roots: [temp], minAgeMs: DAY, registeredMinAgeMs: 0 }
  const kept = await sweepTemp(opts)
  assert.deepEqual(kept.skipped.map(s => [s.name, s.reason]), [['ic-group-AbC123', 'active-pid']])
  assert.ok(existsSync(p))
  process.kill(-pgid, 'SIGKILL')
  assert.ok(await waitUntil(() => !processGroupAlive(pgid)), 'the group is gone')
  const freed = await sweepTemp(opts)
  assert.deepEqual(names(freed.removed), ['ic-group-AbC123'])
})

test('#150 a registered path whose lstat fails with anything but ENOENT keeps its entry and is reported stat-failed (sweep and card cleanup, dry run and real run)', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const regDir = join(temp, TEMP_REGISTRY_DIRNAME)
  mkdirSync(regDir, { mode: 0o700 })
  // ENAMETOOLONG: a portable way to make lstat fail with something other than ENOENT.
  const long = join(temp, `ic-${'x'.repeat(300)}-AbC123`)
  const file = join(regDir, tempEntryName(long))
  writeFileSync(file, JSON.stringify({ v: 1, owner: 'infinite-code', kind: 'test-temp', path: long, pid: deadPid(), createdAt: Date.now() - DAY, worktree: '', todoId: 'td-x' }))
  assert.equal(readTempRegistry(temp)[0].valid, true)
  for (const dryRun of [true, false]) {
    const res = await sweepTemp({ roots: [temp], registeredMinAgeMs: 0, dryRun })
    assert.deepEqual(res.skipped.map(s => s.reason), ['stat-failed'], `dryRun=${dryRun}`)
    assert.equal(res.registry.dropped, 0)
    const card = await cleanupCardTemp({ roots: [temp], todoId: 'td-x', dryRun })
    assert.deepEqual(card.skipped.map(s => s.reason), ['stat-failed'], `card, dryRun=${dryRun}`)
  }
  assert.ok(existsSync(file), 'the entry is kept')
})

test('#150 a registry record without a holder or without a valid createdAt is invalid: only reported, its dir kept (unconfirmed-claim), in the sweep and in card cleanup', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const regDir = join(temp, TEMP_REGISTRY_DIRNAME)
  mkdirSync(regDir, { mode: 0o700 })
  const then = Date.now() - DAY
  const plant = (name, fields) => {
    const p = dir(join(temp, name), { f: 'x' }, 3 * DAY)
    writeFileSync(join(regDir, tempEntryName(p)), JSON.stringify({ v: 1, owner: 'infinite-code', kind: 'test-temp', path: p, worktree: '', todoId: 'td-s', ...fields }))
    return p
  }
  const cases = {
    'ic-noholder-AbC123': [{ createdAt: then }, 'bad-holders'], // neither holders nor pid
    'ic-pidzero-AbC123': [{ createdAt: then, pid: 0 }, 'bad-holders'],
    'ic-emptyholders-AbC123': [{ createdAt: then, holders: [] }, 'bad-holders'],
    'ic-nocreated-AbC123': [{ pid: deadPid() }, 'bad-created-at'],
    'ic-createdzero-AbC123': [{ pid: deadPid(), createdAt: 0 }, 'bad-created-at'],
    'ic-createdstr-AbC123': [{ pid: deadPid(), createdAt: '2026-01-01' }, 'bad-created-at'],
  }
  const planted = Object.entries(cases).map(([n, [fields]]) => plant(n, fields))
  plant('ic-control-AbC123', { pid: deadPid(), createdAt: then })
  for (const dryRun of [true, false]) {
    const res = await sweepTemp({ roots: [temp], minAgeMs: DAY, registeredMinAgeMs: 0, dryRun })
    assert.deepEqual(names(dryRun ? res.wouldRemove : res.removed), ['ic-control-AbC123'], `dryRun=${dryRun}`)
    const why = Object.fromEntries(res.skipped.map(s => [s.name, s.reason]))
    for (const n of Object.keys(cases)) assert.equal(why[n], 'unconfirmed-claim', `${n}, dryRun=${dryRun}`)
    assert.deepEqual(res.registry.invalid.map(i => i.reason).sort(), Object.values(cases).map(([, r]) => r).sort())
  }
  plant('ic-control2-AbC123', { pid: deadPid(), createdAt: then })
  const card = await cleanupCardTemp({ roots: [temp], todoId: 'td-s' })
  assert.deepEqual(names(card.removed), ['ic-control2-AbC123'], 'card cleanup acts on valid records only')
  for (const p of planted) assert.ok(existsSync(p), `${basename(p)} kept`)
})

test('#150 a kernel.lock that parses but names no usable pid ({}, null, a string, 0, -1, 1.5) counts as unreadable; a well-formed lock of a dead pid does not', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const dead = deadPid()
  const bodies = {
    'ic-lockempty-AbC123': '{}', 'ic-locknull-AbC123': 'null', 'ic-lockstr-AbC123': JSON.stringify({ pid: String(dead) }),
    'ic-lockzero-AbC123': '{"pid":0}', 'ic-lockneg-AbC123': '{"pid":-1}', 'ic-lockfrac-AbC123': '{"pid":1.5}',
  }
  for (const [n, body] of Object.entries(bodies)) registeredOld(join(temp, n), { 'data/kernel.lock': body })
  registeredOld(join(temp, 'ic-lockdead-AbC123'), { 'data/kernel.lock': JSON.stringify({ pid: dead }) })
  registeredOld(join(temp, 'ic-lockreg-AbC123'), { 'kernel.lock': '{}' }, { todoId: 'td-l' })
  const card = await cleanupCardTemp({ roots: [temp], todoId: 'td-l' })
  assert.deepEqual(card.skipped.map(s => [s.name, s.reason]), [['ic-lockreg-AbC123', 'lock-unreadable']], 'card cleanup applies the same rule')
  const res = await sweepTemp({ roots: [temp], minAgeMs: DAY, registeredMinAgeMs: 0 })
  assert.deepEqual(names(res.removed), ['ic-lockdead-AbC123'])
  const why = Object.fromEntries(res.skipped.map(s => [s.name, s.reason]))
  for (const n of [...Object.keys(bodies), 'ic-lockreg-AbC123']) assert.equal(why[n], 'lock-unreadable', n)
})

test('#150 a registry file that cannot be removed is an error, not a drop: dropped stays 0, the entry stays, a removed target is still reported', { skip: UID === 0 && 'root ignores permissions' }, async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const dead = deadPid()
  const then = Date.now() - DAY
  const gone = dir(join(temp, 'ic-gone-AbC123'))
  assert.ok(registerTemp({ path: gone, kind: 'test-temp', pid: dead, todoId: 'td-r', now: then }))
  rmSync(gone, { recursive: true })
  const stale = dir(join(temp, 'ic-stale-AbC123'), { f: 'x' }, 3 * DAY)
  assert.ok(registerTemp({ path: stale, kind: 'test-temp', pid: dead, now: then }))
  const regDir = join(temp, TEMP_REGISTRY_DIRNAME)
  chmodSync(regDir, 0o500)
  try {
    const res = await sweepTemp({ roots: [temp], minAgeMs: DAY, registeredMinAgeMs: 0 })
    assert.equal(res.registry.dropped, 0, 'nothing confirmed dropped')
    assert.deepEqual(names(res.removed), ['ic-stale-AbC123'], 'the target removal stands')
    assert.deepEqual(res.errors.map(e => [e.name, e.reason]).sort(), [['ic-gone-AbC123', 'entry-remove-failed'], ['ic-stale-AbC123', 'entry-remove-failed']])
    assert.equal(readdirSync(regDir).length, 2, 'both entries still there')
    const card = await cleanupCardTemp({ roots: [temp], todoId: 'td-r' })
    assert.deepEqual([card.registry.dropped, card.errors.map(e => e.reason)], [0, ['entry-remove-failed']])
  } finally {
    chmodSync(regDir, 0o700)
  }
  const after = await sweepTemp({ roots: [temp], minAgeMs: DAY, registeredMinAgeMs: 0 })
  assert.equal(after.registry.dropped, 2, 'dropped once the registry dir is writable again')
  assert.deepEqual(readdirSync(regDir), [])
})

test('#150 makeRegisteredTemp: a script-temp dir held by this process, carrying the script\'s repository; unregistered once removed', t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const p = makeRegisteredTemp('ic-script-', { base: temp, worktree: root })
  assert.match(basename(p), /^ic-script-[A-Za-z0-9]{6}$/)
  const [e] = readTempRegistry(temp)
  assert.deepEqual([e.valid, e.entry.kind, e.entry.holders, e.entry.worktree], [true, 'script-temp', [{ pid: process.pid, group: false }], root])
  rmSync(p, { recursive: true })
  releaseGoneTemps()
  assert.deepEqual(readTempRegistry(temp), [])
})

test('#150 wiring: every Node script / tool that makes a system temp dir registers it with an owned name', () => {
  const files = [
    ...readdirSync(new URL('../scripts/', import.meta.url)).filter(f => f.endsWith('.mjs')).map(f => `scripts/${f}`),
    ...readdirSync(new URL('../.agents/tools/', import.meta.url)).map(f => `.agents/tools/${f}`),
  ]
  // A root handed to startKernel / launchChromium is registered by them (render-root, kernel / browser as holders).
  const handedToHelper = (src, v) => Boolean(v) && (
    new RegExp(String.raw`\b(?:startKernel|launchChromium)\(\{[^}]*\b(?:root|userDataDir)\s*:\s*${v}\b`).test(src)
    || (['root', 'userDataDir'].includes(v) && new RegExp(String.raw`\b(?:startKernel|launchChromium)\(\{[^}]*[{,]\s*${v}\s*[,}]`).test(src)))
  const handed = []
  const offenders = []
  const registered = []
  for (const f of files) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
    for (const m of src.matchAll(/(?:(\w+)\s*=\s*)?mkdtempSync\(join\(([^,]+),\s*'([^']+)'\)\)/g)) {
      if (!/tmpdir\(\)/.test(m[2])) continue // not a system temp dir (e.g. staging next to an output dir)
      ;(handedToHelper(src, m[1]) ? handed : offenders).push(`${f}:${m[3]}`)
    }
    for (const m of src.matchAll(/makeRegisteredTemp\('([^']+)'/g)) registered.push(`${f}:${m[1]}`)
  }
  assert.deepEqual(offenders, [], 'a system temp dir made with plain mkdtemp and not handed to the render helpers')
  for (const r of ['scripts/readme-shots.mjs:ic-readme-', 'scripts/verify-notifications.mjs:ic-push-ui-']) assert.ok(handed.includes(r), r)
  for (const r of [
    'scripts/replay-map-update.mjs:ic-replay-map-update-', 'scripts/smoke-card.mjs:infinite-code-card-', 'scripts/smoke-card.mjs:infinite-code-card-ws-',
    'scripts/smoke-engine.mjs:infinite-code-smoke-', 'scripts/smoke-engine.mjs:infinite-code-ws-', 'scripts/probe-g13-hermes.mjs:infinite-code-g13-',
    'scripts/smoke-harness.mjs:ic-harness-',
  ]) assert.ok(registered.includes(r), r)
  for (const r of [...handed, ...registered]) assert.match(r.split(':')[1], /^(?:ic|infinite-code|wishrun)-/, `${r}: an owned prefix`)
})

test('#150 registry dir that is a symlink out of the root: nothing is written, read, unregistered or deleted through it, and the root is left alone', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const outside = dir(join(root, 'outside'), { 'keep.txt': 'precious' })
  const old = dir(join(temp, 'ic-old-AbC123'), { f: 'x' }, 3 * DAY)
  // An entry planted outside that names a dir in the root and would be dropped (and its file unlinked) after use.
  const planted = registerTemp({ path: old, kind: 'test-temp', pid: deadPid(), now: Date.now() - DAY })
  assert.ok(planted)
  const entryFile = basename(planted.file)
  rmSync(join(temp, TEMP_REGISTRY_DIRNAME), { recursive: true })
  writeFileSync(join(outside, entryFile), JSON.stringify({
    v: 1, owner: 'infinite-code', kind: 'test-temp', path: old, pid: deadPid(), createdAt: Date.now() - DAY, worktree: '', todoId: '',
  }))
  symlinkSync(outside, join(temp, TEMP_REGISTRY_DIRNAME))
  const before = readdirSync(outside).sort()

  const fresh = dir(join(temp, 'ic-new-AbC123'))
  assert.equal(registerTemp({ path: fresh, kind: 'test-temp' }), null, 'registration refused')
  assert.equal(unregisterTemp(old), false, 'unregister refused')
  assert.deepEqual(readTempRegistry(temp), [], 'not read through the link')
  const res = await sweepTemp({ roots: [temp], minAgeMs: DAY, registeredMinAgeMs: 0 })
  assert.deepEqual(res.registry.unsafe.map(u => u.reason), ['registry-symlink'])
  assert.equal(res.removed.length, 0, 'fail closed: nothing in that root is removed')
  const card = await cleanupCardTemp({ roots: [temp], worktree: root, todoId: 'td-x' })
  assert.equal(card.removed.length, 0)
  assert.deepEqual(readdirSync(outside).sort(), before, 'files outside the root survive')
  assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'precious')
  assert.ok(existsSync(old) && existsSync(fresh))
})

test('#150 fail closed: an unreadable lock of a live kernel, an unreadable lock body and scans cut short by their caps keep the dir', { skip: UID === 0 && 'root ignores permissions' }, async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const unreadable = registeredOld(join(temp, 'ic-lockro-AbC123'), { 'data/kernel.lock': JSON.stringify({ pid: process.pid }) })
  chmodSync(join(unreadable, 'data', 'kernel.lock'), 0o000)
  registeredOld(join(temp, 'ic-lockbad-AbC123'), { 'data/kernel.lock': '{ torn write' })
  const manySubdirs = registeredOld(join(temp, 'ic-manysub-AbC123'))
  for (let i = 0; i < LOCK_SCAN_CAP + 1; i++) mkdirSync(join(manySubdirs, `s${String(i).padStart(4, '0')}`))
  writeFileSync(join(manySubdirs, 's0200', 'kernel.lock'), JSON.stringify({ pid: process.pid })) // beyond the cap in sorted order
  registeredOld(join(temp, 'ic-control-AbC123'), { 'data/kernel.lock': JSON.stringify({ pid: deadPid() }) })
  // The age scan (orphan worktrees): past its cap the answer is unknown, so the dir is skipped.
  const wtRoot = dir(join(root, 'worktrees'))
  const manyFiles = dir(join(wtRoot, 'many-files'))
  for (let i = 0; i < MTIME_SCAN_CAP + 1; i++) writeFileSync(join(manyFiles, `f${String(i).padStart(5, '0')}`), '')
  age(manyFiles, 3 * DAY)
  writeFileSync(join(manyFiles, 'f01000'), 'written just now') // the newest entry sorts beyond any 1000-entry window
  try {
    const res = await sweepTemp({ roots: [temp], minAgeMs: DAY, registeredMinAgeMs: 0 })
    assert.deepEqual(names(res.removed), ['ic-control-AbC123'], 'a readable lock of a dead pid is fine')
    const why = Object.fromEntries(res.skipped.map(s => [s.name, s.reason]))
    assert.deepEqual(why, { 'ic-lockro-AbC123': 'lock-unreadable', 'ic-lockbad-AbC123': 'lock-unreadable', 'ic-manysub-AbC123': 'scan-truncated' })
    for (const n of Object.keys(why)) assert.ok(existsSync(join(temp, n)), `${n} kept`)
    const wts = await sweepOrphanWorktrees({ root: wtRoot, minAgeMs: DAY })
    assert.deepEqual(wts.skipped.map(s => [s.name, s.reason]), [['many-files', 'scan-truncated']])
    assert.ok(existsSync(manyFiles))
  } finally {
    chmodSync(join(unreadable, 'data', 'kernel.lock'), 0o600)
  }
})

test('#150 unregistered dirs are never removed, however old and whatever their name: owned-looking names are only reported (unconfirmed-name, with a count of manual cleanup candidates); hand-made scratch and Chromium singletons counted; render locks and the npx cache ignored', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const old = 3 * DAY
  dir(join(temp, 'ic-old-AbC123'), { 'deep/nested/file.bin': 'x'.repeat(100) }, old)
  dir(join(temp, 'infinite-code-acp-Xy12Zw'), { a: '1' }, old)
  dir(join(temp, 'wishrun-test-Qw12Er'), { a: '1' }, old)
  dir(join(temp, 'ic-deadkernel-AbC123'), { 'data/kernel.lock': JSON.stringify({ pid: deadPid() }) }, old)
  const fresh = dir(join(temp, 'ic-fresh-AbC123'), { a: '1' }, old)
  writeFileSync(join(fresh, 'a'), 'rewritten') // a top-level entry changed just now; the dir's own mtime stays old
  dir(join(temp, 'ic-57-review.foItkNwn'), { a: '1' }, old)
  dir(join(temp, 'k140-red'), { a: '1' }, old)
  dir(join(temp, 'com.google.chrome.for.testing.Zx9Yw8'), { SingletonCookie: '1' }, old)
  const lock = `infinite-code-render-${UID}-abcdef012345.lock`
  dir(join(temp, lock, `${process.pid}-1-abc123`), {}, old)
  dir(join(temp, `${lock}.queue`), { '000000000001-1-1-ab': '' }, old)
  dir(join(temp, `${lock}-Ab12Cd`), {}, old)
  dir(join(temp, 'ic-npx-cache-gemini'), { a: '1' }, old)
  const outside = dir(join(root, 'outside'), { 'keep.txt': 'x' })
  symlinkSync(outside, join(temp, 'ic-link-AbC123'))
  dir(join(temp, 'ic-kernel-AbC123'), { 'data/kernel.lock': JSON.stringify({ pid: process.pid }) }, old)
  writeFileSync(join(temp, 'ic-file-AbC123'), 'x')
  const report = dir(join(root, 'report-only'))
  dir(join(report, 'ic-scratch-AbC123'), { a: '1' }, old)
  writeFileSync(join(report, 'wishrun-1.log'), 'x')
  const before = readdirSync(temp).sort()
  const unconfirmed = ['ic-deadkernel-AbC123', 'ic-file-AbC123', 'ic-fresh-AbC123', 'ic-kernel-AbC123', 'ic-link-AbC123', 'ic-old-AbC123',
    'infinite-code-acp-Xy12Zw', 'wishrun-test-Qw12Er']

  for (const dryRun of [true, false]) {
    const res = await sweepTemp({ roots: [temp], reportRoots: [report], dryRun, minAgeMs: DAY, registeredMinAgeMs: 0 })
    assert.deepEqual([names(res.removed), names(res.wouldRemove), res.bytesFreed, res.bytesWouldFree], [[], [], 0, 0], `dryRun=${dryRun}: nothing removed`)
    assert.deepEqual([...res.report.unconfirmedName.names].sort(), unconfirmed)
    assert.equal(res.report.unconfirmedName.count, unconfirmed.length)
    // Untouched for minAgeMs at their top level: old, acp, wishrun-test, deadkernel, kernel (fresh, link and file are new).
    assert.equal(res.report.unconfirmedName.stale, 5)
    assert.equal(res.report.chromeSingleton, 1, 'unregistered Chromium singleton: counted only')
    assert.deepEqual([...res.report.manualNames].sort(), ['ic-57-review.foItkNwn', 'ic-scratch-AbC123', 'wishrun-1.log'])
    assert.equal(res.report.manualScratch, 3)
    assert.equal(res.errors.length, 0)
  }
  assert.deepEqual(readdirSync(temp).sort(), before, 'every entry of the root is still there')
  assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'x')
})

test('#150 an unregistered dir with an owned-looking name — a Git repository with committed files and evidence/**, or plain user notes — is never removed by the kernel\'s default sweeps (dry run and real run), only reported as unconfirmed-name', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const repo = dir(join(temp, 'ic-user-repo-AbC123'), { 'src/app.mjs': 'export {}\n', 'evidence/k1/shot.json': '{"ok":true}\n' })
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.org')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'user work')
  const head = git(repo, 'rev-parse', 'HEAD')
  const notes = dir(join(temp, 'wishrun-notes-Qw12Er'), { 'notes.md': 'mine' })
  age(repo, 30 * DAY)
  age(notes, 30 * DAY)
  const db = openCoreDb({ dataDir: join(root, 'data') })
  t.after(() => db.close())
  const service = createHygieneService({ db, dataDir: join(root, 'data'), tempRoots: [temp], log: quiet })
  for (const dryRun of [true, false]) {
    const direct = await sweepTemp({ roots: [temp], minAgeMs: DAY, registeredMinAgeMs: 0, dryRun })
    const viaService = (await service.sweep({ dryRun })).temp
    for (const res of [direct, viaService]) {
      assert.deepEqual([res.removed, res.wouldRemove], [[], []], `dryRun=${dryRun}`)
      assert.deepEqual([...res.report.unconfirmedName.names].sort(), ['ic-user-repo-AbC123', 'wishrun-notes-Qw12Er'])
      assert.equal(res.report.unconfirmedName.stale, 2)
    }
  }
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head)
  assert.equal(git(repo, 'status', '--porcelain'), '', 'the repository is untouched')
  assert.equal(readFileSync(join(repo, 'evidence', 'k1', 'shot.json'), 'utf8'), '{"ok":true}\n')
  assert.equal(readFileSync(join(notes, 'notes.md'), 'utf8'), 'mine')
})

test('#150 SIGKILL residue: a killed producer leaves a registered dir; kept while it runs, reclaimed by the next sweep', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const registry = pathToFileURL(join(process.cwd(), 'src/shared/temp-registry.mjs')).href
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { mkdtempSync } from 'node:fs'
    import { join } from 'node:path'
    const { registerTemp } = await import(${JSON.stringify(registry)})
    const d = mkdtempSync(join(${JSON.stringify(temp)}, 'ic-killed-'))
    registerTemp({ path: d, kind: 'test-temp' })
    process.stdout.write(d + '\\n')
    setInterval(() => {}, 1000)
  `], { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => { try { child.kill('SIGKILL') } catch {} })
  const made = await new Promise((resolve, reject) => {
    let out = ''
    child.stdout.on('data', c => { out += c; if (out.includes('\n')) resolve(out.trim()) })
    child.once('exit', () => reject(new Error('producer exited early')))
  })
  const later = Date.now() + HOUR
  const running = await sweepTemp({ roots: [temp], now: later, minAgeMs: DAY, registeredMinAgeMs: 10 * 60 * 1000 })
  assert.deepEqual(running.skipped.map(s => s.reason), ['active-pid'])
  assert.ok(existsSync(made))
  const exited = new Promise(r => child.once('exit', r))
  child.kill('SIGKILL')
  await exited
  assert.equal(readTempRegistry(temp).length, 1, 'a SIGKILLed producer cannot unregister')
  const after = await sweepTemp({ roots: [temp], now: later, minAgeMs: DAY, registeredMinAgeMs: 10 * 60 * 1000 })
  assert.deepEqual(after.removed.map(r => [r.rule, r.kind]), [['registered', 'test-temp']])
  assert.equal(existsSync(made), false)
  assert.equal(readTempRegistry(temp).length, 0)
})

test('#150 card cleanup: dead-producer dirs of that worktree or todo go at once; other worktrees and live producers stay', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const wt = dir(join(root, 'worktrees', 'card-1'))
  const other = dir(join(root, 'worktrees', 'card-2'))
  const dead = deadPid()
  const reg = (name, extra) => {
    const p = dir(join(temp, name), { f: 'x' })
    registerTemp({ path: p, kind: 'test-temp', pid: dead, now: Date.now(), ...extra })
    return p
  }
  const mine = reg('ic-mine-AbC123', { worktree: wt })
  const byId = reg('ic-byid-AbC123', { todoId: 'td-1' })
  const live = reg('ic-live-AbC123', { worktree: wt, pid: process.pid })
  const theirs = reg('ic-theirs-AbC123', { worktree: other })
  rmSync(wt, { recursive: true }) // the merge already removed the worktree: matched by canonical path all the same
  const dry = await cleanupCardTemp({ roots: [temp], worktree: wt, todoId: 'td-1', dryRun: true })
  assert.deepEqual(names(dry.wouldRemove), ['ic-byid-AbC123', 'ic-mine-AbC123'])
  assert.ok(existsSync(mine) && existsSync(byId))
  const res = await cleanupCardTemp({ roots: [temp], worktree: wt, todoId: 'td-1' })
  assert.deepEqual(names(res.removed), ['ic-byid-AbC123', 'ic-mine-AbC123'])
  assert.deepEqual(res.skipped.map(s => [s.name, s.reason]), [['ic-live-AbC123', 'active-pid']])
  assert.ok(existsSync(live) && existsSync(theirs))
  assert.equal(existsSync(mine) || existsSync(byId), false)
})

test('#150 Chromium singleton: registered under the browser pid, kept while it runs, removed through safeRemove after it exits', async () => {
  await runChromeSingletonProbe()
})

test('#150 Chromium singleton outside the allowed temp roots: neither registered nor removed', async () => {
  await runChromeSingletonOutsideProbe()
})

test('#150 Chromium singleton that cannot be removed: registration kept for the sweep, failure recorded', { skip: UID === 0 && 'root ignores permissions' }, async () => {
  await runChromeSingletonRemoveFailureProbe()
})

// ── 备份保留 / 日志上限 ───────────────────────────────────────────────────────────────────────────────────────

function sqliteFile(p, ageMs) {
  const db = new DatabaseSync(p)
  db.exec('CREATE TABLE t (x)')
  db.close()
  if (ageMs) age(p, ageMs)
  return p
}

test('#150 backups: newest N per kind always kept, older ones past retention removed with -wal/-shm; unknown and header-less files kept', async t => {
  const root = mkRoot(t)
  const b = dir(join(root, 'backups'))
  const outside = sqliteFile(join(root, 'outside.sqlite'), 99 * DAY)
  sqliteFile(join(b, 'infinite-code-s1.sqlite'), 1 * DAY)
  writeFileSync(join(b, 'infinite-code-s1.sqlite-wal'), '')
  sqliteFile(join(b, 'infinite-code.sqlite.k2-before-x.20261101'), 5 * DAY)
  sqliteFile(join(b, 'infinite-code-s6.sqlite'), 10 * DAY)
  sqliteFile(join(b, 'infinite-code-s3.sqlite'), 40 * DAY)
  const s4 = sqliteFile(join(b, 'infinite-code.sqlite.k4-before-y.20261001'), 60 * DAY)
  for (const suffix of ['-wal', '-shm']) { writeFileSync(s4 + suffix, ''); age(s4 + suffix, 60 * DAY) }
  const snap = dir(join(b, 'pre-abc1234-20261001'))
  sqliteFile(join(snap, 'infinite-code.sqlite'))
  sqliteFile(join(snap, 'kernel.sqlite'))
  age(snap, 70 * DAY)
  dir(join(b, 'notes'), { 'readme.txt': 'x' }, 99 * DAY)
  for (const [n, d] of [['trim-1700000000000.jsonl', 90], ['trim-1700000000001.jsonl', 80], ['trim-1700000000002.jsonl', 70]]) {
    writeFileSync(join(b, n), '{}\n')
    age(join(b, n), d * DAY)
  }
  writeFileSync(join(b, 'fake.sqlite'), 'not a database')
  age(join(b, 'fake.sqlite'), 99 * DAY)
  writeFileSync(join(b, 'ai.infinite-code.kernel.plist.20261210.loopback'), '<plist/>')
  age(join(b, 'ai.infinite-code.kernel.plist.20261210.loopback'), 99 * DAY)
  writeFileSync(join(b, 'gone.sqlite-wal'), 'x')
  age(join(b, 'gone.sqlite-wal'), 99 * DAY)
  writeFileSync(join(b, 'fresh-orphan.sqlite-shm'), 'x')
  symlinkSync(outside, join(b, 'link.sqlite'))
  const expected = [
    'gone.sqlite-wal', 'infinite-code-s3.sqlite', 'infinite-code.sqlite.k4-before-y.20261001',
    'infinite-code.sqlite.k4-before-y.20261001-shm', 'infinite-code.sqlite.k4-before-y.20261001-wal',
    'pre-abc1234-20261001', 'trim-1700000000000.jsonl',
  ]
  const dry = await pruneBackups({ dirs: [b], keep: 2, retentionDays: 30, dryRun: true })
  assert.deepEqual(names(dry.wouldRemove), expected)
  assert.deepEqual(names(dry.removed), [])
  for (const n of expected) assert.ok(existsSync(join(b, n)))

  const res = await pruneBackups({ dirs: [b], keep: 2, retentionDays: 30 })
  assert.deepEqual(names(res.removed), expected)
  for (const n of expected) assert.equal(existsSync(join(b, n)), false, `${n} removed`)
  for (const n of ['infinite-code-s1.sqlite', 'infinite-code-s1.sqlite-wal', 'infinite-code.sqlite.k2-before-x.20261101',
    'infinite-code-s6.sqlite', 'trim-1700000000001.jsonl', 'trim-1700000000002.jsonl', 'fake.sqlite', 'notes',
    'ai.infinite-code.kernel.plist.20261210.loopback', 'fresh-orphan.sqlite-shm', 'link.sqlite']) assert.ok(existsSync(join(b, n)), `${n} kept`)
  assert.ok(existsSync(outside), 'symlink target untouched')
  assert.deepEqual(res.unknown.map(u => u.name).sort(), ['ai.infinite-code.kernel.plist.20261210.loopback', 'fake.sqlite', 'link.sqlite', 'notes'])

  // keep is clamped to at least 1: the newest backup survives any retention.
  const only = dir(join(root, 'only'))
  sqliteFile(join(only, 'a.sqlite'), 400 * DAY)
  sqliteFile(join(only, 'b.sqlite'), 500 * DAY)
  const one = await pruneBackups({ dirs: [only], keep: 0, retentionDays: 1 })
  assert.deepEqual(names(one.removed), ['b.sqlite'])
  assert.ok(existsSync(join(only, 'a.sqlite')))
})

test('#150 logs: rotated generations go oldest first, then live files over the cap are rotated (largest first) and the copy dropped until the cap holds; non-JSONL never touched', t => {
  const root = mkRoot(t)
  const logs = dir(join(root, 'logs'))
  const put = (n, bytes, d) => { writeFileSync(join(logs, n), 'x'.repeat(bytes)); if (d) age(join(logs, n), d * DAY) }
  put('a.jsonl', 300)
  put('a.jsonl.1', 400, 3)
  put('b.jsonl.1', 400, 2)
  put('c.jsonl.1', 400, 1)
  put('kernel.out.log', 5000)
  const dry = capLogFiles({ dir: logs, maxTotalBytes: 1000, dryRun: true })
  assert.deepEqual(dry.deleted.map(f => f.name), ['a.jsonl.1', 'b.jsonl.1'])
  assert.ok(existsSync(join(logs, 'a.jsonl.1')))
  const res = capLogFiles({ dir: logs, maxTotalBytes: 1000 })
  assert.deepEqual(res.deleted.map(f => f.name), ['a.jsonl.1', 'b.jsonl.1'])
  assert.deepEqual([res.totalBefore, res.totalAfter, res.overCap, res.rotated.length], [1500, 700, false, 0])
  assert.deepEqual(readdirSync(logs).sort(), ['a.jsonl', 'c.jsonl.1', 'kernel.out.log'])
  const tight = capLogFiles({ dir: logs, maxTotalBytes: 100 })
  assert.deepEqual(tight.deleted.map(f => f.name), ['c.jsonl.1', 'a.jsonl.1'])
  assert.deepEqual(tight.rotated.map(f => f.name), ['a.jsonl'], 'the live file is rotated out once the generations are gone')
  assert.deepEqual([tight.totalAfter, tight.overCap], [0, false])
  assert.deepEqual(readdirSync(logs).sort(), ['kernel.out.log'], 'kernel.out.log (not JSONL) never touched')
  appendFileSync(join(logs, 'a.jsonl'), '{"next":1}\n')
  assert.equal(readFileSync(join(logs, 'a.jsonl'), 'utf8'), '{"next":1}\n', 'the writer starts a new file')
})

test('#150 logs: many small live files over the cap converge on the cap (dry run plans the same); no permanent overCap', t => {
  const root = mkRoot(t)
  const logs = dir(join(root, 'logs'))
  for (const n of ['p', 'q', 'r', 's', 't']) writeFileSync(join(logs, `${n}.jsonl`), 'x'.repeat(300))
  writeFileSync(join(logs, 'q.jsonl'), 'x'.repeat(350))
  const plan = capLogFiles({ dir: logs, maxTotalBytes: 1000, dryRun: true })
  assert.deepEqual(readdirSync(logs).length, 5, 'dry run changes nothing')
  const res = capLogFiles({ dir: logs, maxTotalBytes: 1000 })
  for (const r of [plan, res]) {
    assert.deepEqual(r.rotated.map(f => f.name), ['q.jsonl', 'p.jsonl'], 'largest first, then by name')
    assert.deepEqual([r.totalBefore, r.totalAfter, r.overCap], [1550, 900, false])
  }
  assert.deepEqual(readdirSync(logs).sort(), ['r.jsonl', 's.jsonl', 't.jsonl'])
})

test('#150 logs: a current *.jsonl is never deleted for its age (only rotated generations expire)', t => {
  const root = mkRoot(t)
  const logs = dir(join(root, 'logs'))
  writeFileSync(join(logs, 'quiet.jsonl'), 'x'.repeat(10))
  age(join(logs, 'quiet.jsonl'), 40 * DAY)
  writeFileSync(join(logs, 'quiet.jsonl.1'), 'y'.repeat(20))
  age(join(logs, 'quiet.jsonl.1'), 40 * DAY)
  const rot = rotateLogFiles({ dir: logs, maxBytes: 1_000_000, retentionDays: 30 })
  assert.deepEqual(rot.deleted, [{ name: 'quiet.jsonl.1', bytes: 20 }])
  assert.equal(readFileSync(join(logs, 'quiet.jsonl'), 'utf8').length, 10, 'old but current: kept')
})

test('#150 logs: rotation and cap in one round — the dry-run plan equals the real run', t => {
  const root = mkRoot(t)
  const logs = dir(join(root, 'logs'))
  const seed = () => {
    writeFileSync(join(logs, 'a.jsonl'), 'x'.repeat(600))
    writeFileSync(join(logs, 'a.jsonl.1'), 'y'.repeat(400))
    age(join(logs, 'a.jsonl.1'), 2 * DAY)
    writeFileSync(join(logs, 'b.jsonl.1'), 'z'.repeat(400))
    age(join(logs, 'b.jsonl.1'), 3 * DAY)
  }
  seed()
  const opts = { dir: logs, maxBytes: 500, retentionDays: 30 }
  const dryRot = rotateLogFiles({ ...opts, dryRun: true })
  const dryCap = capLogFiles({ dir: logs, maxTotalBytes: 700, dryRun: true, after: dryRot })
  assert.deepEqual(readdirSync(logs).sort(), ['a.jsonl', 'a.jsonl.1', 'b.jsonl.1'], 'dry run changes nothing')
  const rot = rotateLogFiles(opts)
  const cap = capLogFiles({ dir: logs, maxTotalBytes: 700 })
  const view = (r, c) => ({ rotated: r.rotated, expired: r.deleted, capped: c.deleted, before: c.totalBefore, after: c.totalAfter })
  assert.deepEqual(view(dryRot, dryCap), view(rot, cap))
  assert.deepEqual(view(rot, cap), {
    rotated: [{ name: 'a.jsonl', bytes: 600, replacedBytes: 400 }], expired: [],
    capped: [{ name: 'b.jsonl.1', bytes: 400 }], before: 1000, after: 600,
  })
  assert.deepEqual(readdirSync(logs).sort(), ['a.jsonl.1'])
  assert.equal(readFileSync(join(logs, 'a.jsonl.1'), 'utf8'), 'x'.repeat(600))
})

// ── 孤儿工作树 ────────────────────────────────────────────────────────────────────────────────────────────────

function repoWithWorktrees(root, { gitignore = '' } = {}) {
  const repo = dir(join(root, 'repo'))
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.org')
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  git(repo, 'add', 'a.txt')
  if (gitignore) {
    writeFileSync(join(repo, '.gitignore'), gitignore)
    git(repo, 'add', '.gitignore')
  }
  git(repo, 'commit', '-m', 'init')
  const wtRoot = dir(join(root, 'data', 'worktrees'))
  const add = (name, ageMs) => {
    const p = join(wtRoot, name)
    git(repo, 'worktree', 'add', '-b', `card/${name}`, p)
    if (ageMs) age(p, ageMs)
    return p
  }
  return { repo, wtRoot, add }
}

test('#150 log bytes: the totals count the older generation a rotation replaces; dry-run totals equal the real run and the bytes actually freed', async t => {
  const root = mkRoot(t)
  const logs = dir(join(root, 'logs'))
  const MB = 1024 * 1024
  const put = (n, bytes, days = 0) => {
    const f = join(logs, n)
    writeFileSync(f, '')
    truncateSync(f, bytes)
    if (days) age(f, days * DAY)
  }
  put('a.jsonl', 9 * MB) // over the 8 MB rotation size: becomes a.jsonl.1 …
  put('a.jsonl.1', 5 * MB, 2) // … replacing this generation: 5 MB
  put('b.jsonl.1', 1 * MB, 40) // past retentionDays (30): 1 MB
  put('c.jsonl.1', 8 * MB, 3) // 9 + 8 MB over the 16 MB cap after the rotation: the oldest generation goes, 8 MB
  const total = () => readdirSync(logs).reduce((n, f) => n + statSync(join(logs, f)).size, 0)
  const db = openCoreDb({ dataDir: join(root, 'data') })
  t.after(() => db.close())
  const service = createHygieneService({ db, dataDir: join(root, 'data'), logDir: logs, logRotateBytes: 8 * MB, log: quiet })
  service.saveConfig({ logMaxTotalMB: 16 })
  const before = total()
  const dry = await service.sweep({ dryRun: true })
  assert.equal(total(), before, 'dry run changes nothing')
  const real = await service.sweep({ dryRun: false })
  const freed = before - total()
  assert.equal(freed, 14 * MB)
  assert.equal(real.totals.bytesFreed, freed, 'the real totals report what was actually freed')
  assert.equal(dry.totals.bytesWouldFree, real.totals.bytesFreed, 'the dry-run plan equals the real run')
  assert.deepEqual([dry.totals.wouldRemove, real.totals.removed], [3, 3])
  assert.deepEqual(readdirSync(logs).sort(), ['a.jsonl.1'])
})

test('#150 hygiene-report (read-only) plans the same log rotation + cap as a real run, and changes nothing', t => {
  const root = mkRoot(t)
  const home = dir(join(root, 'home'))
  const logs = dir(join(home, 'logs'))
  const emptyTemp = dir(join(root, 'tmp'))
  // The same fixture as the one-round rotate + cap test: the rotation replaces a.jsonl.1, so only b.jsonl.1 is capped.
  writeFileSync(join(logs, 'a.jsonl'), 'x'.repeat(600))
  writeFileSync(join(logs, 'a.jsonl.1'), 'y'.repeat(400))
  age(join(logs, 'a.jsonl.1'), 2 * DAY)
  writeFileSync(join(logs, 'b.jsonl.1'), 'z'.repeat(400))
  age(join(logs, 'b.jsonl.1'), 3 * DAY)
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('INFINITE_CODE_') && k !== 'NODE_TEST_CONTEXT'))
  const r = spawnSync(process.execPath, ['scripts/hygiene-report.mjs', '--json', '--log-rotate-bytes=500', '--log-cap-bytes=700', `--temp-roots=${emptyTemp}`], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 60_000, env: { ...env, INFINITE_CODE_HOME: home },
  })
  assert.equal(r.status, 0, r.stderr)
  const report = JSON.parse(r.stdout).logs
  assert.deepEqual(readdirSync(logs).sort(), ['a.jsonl', 'a.jsonl.1', 'b.jsonl.1'], 'the report changes nothing')
  const real = logHygiene({ dir: logs, maxBytes: 500, retentionDays: 30, maxTotalBytes: 700 })
  assert.deepEqual(report, {
    rotate: real.rotated.length,
    expire: { count: real.deleted.length, bytes: real.deleted.reduce((n, f) => n + f.bytes, 0) },
    cap: { maxTotalBytes: 700, totalBefore: real.cap.totalBefore, wouldDelete: real.cap.deleted.length, totalAfter: real.cap.totalAfter, overCap: real.cap.overCap },
  })
  assert.deepEqual([report.rotate, report.cap.wouldDelete, report.cap.totalBefore, report.cap.totalAfter], [1, 1, 1000, 600])
  assert.deepEqual(readdirSync(logs).sort(), ['a.jsonl.1'], 'the real run did what the report planned')
})

test('#150 orphan worktrees: git-ignored files or dirs keep an otherwise clean worktree (reported as ignored); only WishRun\'s own dependency links do not count, and their targets survive', async t => {
  const root = mkRoot(t)
  const { repo, wtRoot, add } = repoWithWorktrees(root, { gitignore: '*.local\nbuild/\nnode_modules\n' })
  const old = 3 * DAY
  const ignoredFile = add('wt-ignored-file')
  writeFileSync(join(ignoredFile, 'notes.local'), 'my notes')
  age(ignoredFile, old)
  const ignoredDir = add('wt-ignored-dir')
  dir(join(ignoredDir, 'build'), { 'out.bin': 'x' })
  age(ignoredDir, old)
  // A bootstrap link (node_modules → the repository's own): WishRun's, unlinked with the worktree, target untouched.
  dir(join(repo, 'node_modules', 'pkg'), { 'index.js': 'kept' })
  const linked = add('wt-bootstrap')
  symlinkSync(join(repo, 'node_modules'), join(linked, 'node_modules'))
  age(linked, old)
  // The same name pointing outside the repository is not a bootstrap link: it counts as ignored content.
  const elsewhere = dir(join(root, 'elsewhere-deps'), { 'x.js': 'x' })
  const foreignLink = add('wt-foreign-link')
  symlinkSync(elsewhere, join(foreignLink, 'node_modules'))
  age(foreignLink, old)
  for (const dryRun of [true, false]) {
    const res = await sweepOrphanWorktrees({ root: wtRoot, minAgeMs: DAY, dryRun })
    assert.deepEqual(names(dryRun ? res.wouldRemove : res.removed), ['wt-bootstrap'], `dryRun=${dryRun}`)
    assert.deepEqual(Object.fromEntries(res.skipped.map(s => [s.name, s.reason])),
      { 'wt-foreign-link': 'ignored', 'wt-ignored-dir': 'ignored', 'wt-ignored-file': 'ignored' }, `dryRun=${dryRun}`)
  }
  assert.equal(readFileSync(join(ignoredFile, 'notes.local'), 'utf8'), 'my notes')
  assert.equal(readFileSync(join(ignoredDir, 'build', 'out.bin'), 'utf8'), 'x')
  assert.equal(existsSync(linked), false)
  assert.equal(readFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'kept', 'the bootstrap link target survives')
  assert.equal(readFileSync(join(elsewhere, 'x.js'), 'utf8'), 'x')
})

test('#150 orphan worktrees: only an unreferenced clean worktree past the threshold goes (branch kept); dirty, fresh, referenced, non-git, symlinked stay', async t => {
  const root = mkRoot(t)
  const { repo, wtRoot, add } = repoWithWorktrees(root)
  const old = 3 * DAY
  const ref = add('wt-ref', old)
  const orphan = add('wt-orphan', old)
  const dirty = add('wt-dirty')
  writeFileSync(join(dirty, 'unsaved.txt'), 'work in progress')
  age(dirty, old)
  const fresh = add('wt-fresh')
  const stray = dir(join(wtRoot, 'stray'), { 'notes.txt': 'x' }, old)
  const empty = dir(join(wtRoot, 'empty'), {}, old)
  const outside = dir(join(root, 'outside'), { 'keep.txt': 'x' })
  symlinkSync(outside, join(wtRoot, 'link'))
  const terminal = [{ id: 'td-9', number: 9, phase: 'done', archived: true, worktreePath: ref }]

  const busy = await sweepOrphanWorktrees({ root: wtRoot, referenced: [ref], busy: true, minAgeMs: DAY, terminal })
  assert.deepEqual(busy.skipped, [{ name: '*', reason: 'worktree-being-prepared' }])
  assert.equal(busy.terminalResidue.length, 1, 'terminal card worktree: reported only')

  const dry = await sweepOrphanWorktrees({ root: wtRoot, referenced: [ref], dryRun: true, minAgeMs: DAY })
  assert.deepEqual(names(dry.wouldRemove), ['empty', 'wt-orphan'])
  assert.ok(existsSync(orphan) && existsSync(empty))

  const res = await sweepOrphanWorktrees({ root: wtRoot, referenced: [ref], minAgeMs: DAY })
  assert.deepEqual(names(res.removed), ['empty', 'wt-orphan'])
  assert.equal(existsSync(orphan), false)
  assert.equal(existsSync(empty), false)
  assert.ok(!git(repo, 'worktree', 'list', '--porcelain').includes('wt-orphan'), 'unregistered from git')
  assert.equal(git(repo, 'rev-parse', '--verify', 'refs/heads/card/wt-orphan').length, 40, 'branch kept')
  const why = Object.fromEntries(res.skipped.map(s => [s.name, s.reason]))
  assert.deepEqual(why, { 'link': 'symlink', 'stray': 'not-git-worktree', 'wt-dirty': 'dirty', 'wt-fresh': 'fresh' })
  assert.equal(readFileSync(join(dirty, 'unsaved.txt'), 'utf8'), 'work in progress')
  for (const p of [ref, fresh, stray, join(outside, 'keep.txt')]) assert.ok(existsSync(p))
})

// ── 内核接入：卡片终态 / 每日维护 / 启动 / RPC ──────────────────────────────────────────────────────────────────

function hygieneCore(t, root, hygiene, opts = {}) {
  const core = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: dir(join(root, 'ws')), log: quiet, startupRecovery: false, drainOnStartup: false,
    hygiene, ...opts,
  })
  t.after(() => core.dispose())
  return core
}

test('#150 card terminal transitions (close / complete / cancel / discard / delete) clean that card\'s registered temp; an active card is protected', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const core = hygieneCore(t, root, { tempRoots: [temp] })
  const { db, orchestrator: o } = core
  const project = db.createProject({ name: 'p', repoPath: dir(join(root, 'not-a-repo')) })
  const dead = deadPid()
  const card = (title, patch = {}, kind = 'code') => {
    const td = db.createTodo({ projectId: project.id, title, kind })
    const wt = patch.worktreePath === '' ? '' : dir(join(root, 'wts', title))
    db.updateTodo(td.id, { worktreePath: wt, ...patch })
    const p = dir(join(temp, `ic-${title}-AbC123`), { f: 'x' })
    registerTemp({ path: p, kind: 'test-temp', pid: dead, worktree: wt, todoId: wt ? '' : td.id })
    return { id: td.id, wt, temp: p }
  }
  const closed = card('closed')
  const liveSameWt = dir(join(temp, 'ic-closed-live-AbC123'), { f: 'x' })
  registerTemp({ path: liveSameWt, kind: 'test-temp', pid: process.pid, worktree: closed.wt })
  const completed = card('completed', { worktreePath: '', phase: 'review' }, 'research')
  const cancelled = card('cancelled', { phase: 'building' })
  const discarded = card('discarded', { phase: 'failed' })
  const deleted = card('deleted')
  const active = card('active')
  const untouched = card('untouched')
  const doomed = db.createProject({ name: 'doomed', repoPath: dir(join(root, 'doomed-repo')) })
  const doomedTodo = db.createTodo({ projectId: doomed.id, title: 'doomed', kind: 'code' })
  const doomedWt = dir(join(root, 'wts', 'doomed'))
  db.updateTodo(doomedTodo.id, { worktreePath: doomedWt })
  const doomedTemp = dir(join(temp, 'ic-doomed-AbC123'), { f: 'x' })
  registerTemp({ path: doomedTemp, kind: 'test-temp', pid: dead, worktree: doomedWt })

  await o.closeTodo({ todoId: closed.id })
  await o.completeTodo({ todoId: completed.id })
  await o.cancelBuild({ todoId: cancelled.id })
  await o.cancelBuild({ todoId: discarded.id, discard: true })
  await core.dispatchRpc('todo-action', { todoId: deleted.id, action: 'delete' })
  await o.closeTodo({ todoId: active.id })
  db.updateTodo(active.id, { phase: 'queued' }) // re-queued before its cleanup ran: active again
  await core.dispatchRpc('delete-project', { id: doomed.id })
  await o.flushCardHygiene()
  assert.equal(existsSync(doomedTemp), false, 'deleting a project cleans its cards\' temp')

  for (const c of [closed, completed, cancelled, discarded, deleted]) assert.equal(existsSync(c.temp), false, `${c.temp} cleaned`)
  assert.ok(existsSync(liveSameWt), 'a live producer in the same worktree keeps its dir')
  assert.ok(existsSync(active.temp), 'active (queued) card: not cleaned')
  assert.ok(existsSync(untouched.temp), 'a card that did not change state: not cleaned')
  const { cards } = await core.dispatchRpc('get-hygiene-status', {})
  const byReason = Object.fromEntries(cards.map(c => [c.reason + (c.skipped === 'card-active' ? ':active' : ''), c]))
  for (const r of ['closed', 'completed', 'cancelled', 'discarded', 'deleted', 'project-deleted']) assert.equal(byReason[r]?.removed, 1, `${r} recorded`)
  assert.ok(byReason['closed:active'], 'the active card is recorded as skipped')
})

test('#150 merge_build success cleans the merged card\'s registered temp after the worktree is gone', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const repo = dir(join(root, 'repo'))
  const dataDir = join(root, 'data')
  const wt = join(dataDir, 'worktrees', 'card')
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.org')
  git(repo, 'commit', '--allow-empty', '-m', 'v1')
  git(repo, 'worktree', 'add', '-b', 'card/150', wt)
  writeFileSync(join(wt, 'check.mjs'), "console.log('v2')\n")
  git(wt, 'add', 'check.mjs')
  git(wt, 'commit', '-m', 'v2')
  const v2 = git(wt, 'rev-parse', 'HEAD')
  const gate = await runDeterministicTestGate({ command: 'node check.mjs', cwd: wt })
  assert.equal(gate.exitCode, 0)
  const core = hygieneCore(t, root, { tempRoots: [temp] })
  const { db, orchestrator: o } = core
  const project = db.createProject({ name: 'repo', repoPath: repo, testCommand: 'node check.mjs' })
  const { id } = db.createTodo({ projectId: project.id, title: 'feature', kind: 'code' })
  db.updateTodo(id, { phase: 'review', branchName: 'card/150', worktreePath: wt, testGate: { ...gate, headSha: v2 }, reviewSha: v2, review: { verdict: 'APPROVED' } })
  const leftover = dir(join(temp, 'ic-merge-render-AbC123'), { profile: 'x' })
  registerTemp({ path: leftover, kind: 'render-root', pid: deadPid(), worktree: wt })
  const { todo } = await o.mergeBuild({ todoId: id })
  assert.equal(todo.phase, 'done')
  assert.equal(existsSync(wt), false, 'existing logic removed the worktree')
  await o.flushCardHygiene()
  assert.equal(existsSync(leftover), false, 'the card\'s render leftover is cleaned')
  const { cards } = await core.dispatchRpc('get-hygiene-status', {})
  assert.equal(cards[0].reason, 'merged')
  assert.equal(cards[0].removed, 1)
})

test('#150 daily maintenance + RPCs: config clamped, dry run first, then real sweep; fresh / unknown / project repo with evidence kept; status visible', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const logs = dir(join(root, 'logs'))
  const core = hygieneCore(t, root, { tempRoots: [temp] }, { logDir: logs, logRotateBytes: 1_000_000 })
  const { db, orchestrator: o } = core
  const old = 3 * DAY
  // Over the 16 MB cap only if this round's rotation is ignored: big.jsonl → big.jsonl.1 replaces the old generation.
  writeFileSync(join(logs, 'big.jsonl'), Buffer.alloc(9 * 1024 * 1024))
  writeFileSync(join(logs, 'big.jsonl.1'), Buffer.alloc(9 * 1024 * 1024))
  age(join(logs, 'big.jsonl.1'), 2 * DAY)
  registeredOld(join(temp, 'ic-old-AbC123'), { 'big.bin': 'x'.repeat(1000) })
  dir(join(temp, 'ic-fresh-AbC123'), { a: '1' })
  dir(join(temp, 'ic-unregistered-AbC123'), { a: '1' }, old)
  dir(join(temp, 'mystery'), { a: '1' }, old)
  // Registered as a test temp root, later made a project's repository: the registry is no licence to remove it.
  const repoInTemp = registeredOld(join(temp, 'ic-repo-AbC123'), { 'evidence/k1/shot.png': 'png', 'src/a.mjs': 'x' })
  db.createProject({ name: 'tmp-repo', repoPath: repoInTemp })
  const backups = dir(join(root, 'data', 'backups'))
  for (const [n, d] of [['s1.sqlite', 2], ['s2.sqlite', 3], ['s3.sqlite', 4]]) sqliteFile(join(backups, n), d * DAY)
  const orphan = dir(join(root, 'data', 'worktrees', 'leftover'), {}, old)
  writeFileSync(join(logs, 'acp-frames.jsonl'), '{}\n')

  const saved = await core.dispatchRpc('save-hygiene-config', { config: { backupKeep: 0, logMaxTotalMB: 1, backupRetentionDays: 1, foo: 1 } })
  assert.equal(saved.config.backupKeep, 1)
  assert.equal(saved.config.logMaxTotalMB, 16)
  assert.equal(saved.config.backupRetentionDays, 1)
  assert.equal('foo' in saved.config, false)
  assert.deepEqual(normalizeHygieneConfig({ tempMinAgeHours: 'x', registeredMinAgeMinutes: -5 }), { ...normalizeHygieneConfig({}), registeredMinAgeMinutes: 1 })

  await core.dispatchRpc('save-hygiene-config', { dryRun: true })
  const now = Date.now()
  const tick = await o.tickMaintenance(now)
  assert.equal(tick.ran, true)
  assert.equal(tick.hygiene.dryRun, true)
  assert.ok(tick.hygiene.totals.wouldRemove >= 4, 'temp + 2 backups + orphan worktree would go')
  assert.equal(tick.hygiene.totals.removed, 0)
  assert.deepEqual(tick.logs.rotated.map(r => r.name), ['big.jsonl'], 'log rotation rides the same tick')
  assert.deepEqual(tick.logs.cap.deleted, [], 'the dry-run cap is computed after this round\'s rotation')
  assert.equal(tick.logs.cap.totalAfter, 9 * 1024 * 1024 + 3)
  assert.ok(existsSync(join(temp, 'ic-old-AbC123')) && existsSync(orphan) && existsSync(join(backups, 's3.sqlite')))
  assert.equal((await o.tickMaintenance(now + 60_000)).ran, false, 'still throttled for 24 h')

  const manual = await core.dispatchRpc('run-hygiene-sweep', {})
  assert.equal(manual.dryRun, true, 'a manual sweep is a dry run by default')
  assert.ok(existsSync(join(temp, 'ic-old-AbC123')))

  await core.dispatchRpc('save-hygiene-config', { dryRun: false })
  const real = await core.dispatchRpc('run-hygiene-sweep', { dryRun: false })
  assert.equal(real.ran, true)
  assert.deepEqual(real.logs.cap.deleted, [], 'real run: same plan as the dry run')
  assert.deepEqual(readdirSync(logs).sort(), ['acp-frames.jsonl', 'big.jsonl.1'])
  assert.equal(existsSync(join(temp, 'ic-old-AbC123')), false)
  assert.equal(existsSync(orphan), false)
  assert.deepEqual(readdirSync(backups).sort(), ['s1.sqlite'])
  for (const p of [join(temp, 'ic-fresh-AbC123'), join(temp, 'ic-unregistered-AbC123'), join(temp, 'mystery'),
    join(repoInTemp, 'evidence', 'k1', 'shot.png'), join(repoInTemp, 'src', 'a.mjs')]) {
    assert.ok(existsSync(p), `${p} kept`)
  }
  assert.equal(real.temp.skippedReasons['protected-contains'], 1, 'a project repository is never removed')
  assert.deepEqual([...real.temp.report.unconfirmedName.names].sort(), ['ic-fresh-AbC123', 'ic-unregistered-AbC123'], 'unregistered: reported only')
  assert.ok(real.totals.removed >= 4)
  assert.ok(real.totals.bytesFreed >= 1000)
  const status = await core.dispatchRpc('get-hygiene-status', {})
  assert.equal(status.last.at, real.at)
  assert.equal(status.last.totals.removed, real.totals.removed)
  assert.deepEqual(status.roots.temp, [temp])
  const retention = await core.dispatchRpc('get-retention-status', {})
  assert.equal(retention.hygiene.totals.removed, real.totals.removed, 'the retention status shows the last sweep')
})

test('#150 a daily maintenance tick that meets a sweep still in flight does not record the day as done; the next tick runs the daily sweep, then the 24 h throttle applies', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const core = hygieneCore(t, root, { tempRoots: [temp] })
  const { db, orchestrator: o } = core
  const target = registeredOld(join(temp, 'ic-daily-AbC123'), { f: 'x' })
  const manual = o.runHygieneSweep({ dryRun: true, reason: 'manual' }) // in flight, not awaited
  const now = Date.now()
  const first = await o.tickMaintenance(now)
  assert.deepEqual([first.ran, first.reason], [false, 'hygiene-in-flight'])
  assert.equal(db.getKv('maintenance.daily', null), null, 'the day is not recorded as done')
  assert.equal((await manual).reason, 'manual')
  assert.ok(existsSync(target), 'the manual sweep was a dry run')
  const second = await o.tickMaintenance(now + 60_000)
  assert.equal(second.ran, true)
  assert.deepEqual([second.hygiene.reason, second.hygiene.dryRun], ['daily', false])
  assert.equal(existsSync(target), false, 'the daily sweep really ran')
  assert.equal(db.getKv('maintenance.daily', null)?.at, now + 60_000)
  assert.equal((await o.tickMaintenance(now + 120_000)).ran, false, 'then throttled for 24 h')
})

test('#150 startup sweep runs once after start-up reconciliation; concurrent sweeps never overlap', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  registeredOld(join(temp, 'ic-boot-AbC123'), { a: '1' })
  const core = hygieneCore(t, root, { tempRoots: [temp], startupDelayMs: 0 })
  await core.orchestrator.startupRecovery
  const deadline = Date.now() + 10_000
  while (!core.db.getKv('hygiene.last', null) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
  const last = core.db.getKv('hygiene.last', null)
  assert.equal(last?.reason, 'startup')
  assert.equal(existsSync(join(temp, 'ic-boot-AbC123')), false)

  const [a, b] = await Promise.all([
    core.dispatchRpc('run-hygiene-sweep', {}),
    core.dispatchRpc('run-hygiene-sweep', {}),
  ])
  assert.deepEqual([a.ran, b.ran].sort(), [false, true])
  assert.equal([a, b].find(x => !x.ran).reason, 'in-flight')

  // Without startupDelayMs (tests, scripts, --rpc) no startup sweep is scheduled.
  const root2 = mkRoot(t)
  const quietCore = hygieneCore(t, root2, { tempRoots: [temp] })
  await quietCore.orchestrator.startupRecovery
  await new Promise(r => setTimeout(r, 100))
  assert.equal(quietCore.db.getKv('hygiene.last', null), null)
})

test('#150 one-shot --rpc kernels (even on an explicit INFINITE_CODE_HOME, even with the system-temp opt-in) get no system temp or kernel backup roots', t => {
  const root = mkRoot(t)
  const home = join(root, 'home')
  // The gate runs under the kernel's launchd environment (INFINITE_CODE_DATA_DIR = the live data dir, ports …):
  // drop every inherited INFINITE_CODE_* and pin the data dir, so the child can never resolve the live kernel's.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('INFINITE_CODE_')))
  const r = spawnSync(process.execPath, ['main.mjs', '--rpc', 'get-hygiene-status', '--data-dir', join(home, 'data')], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 60_000,
    env: { ...env, INFINITE_CODE_HOME: home, INFINITE_CODE_WORKSPACE: join(root, 'ws'), INFINITE_CODE_HYGIENE_SYSTEM_TEMP: '1', NODE_TEST_CONTEXT: '' },
  })
  assert.equal(r.status, 0, r.stderr)
  const status = JSON.parse(r.stdout)
  assert.deepEqual(status.roots.temp, [])
  assert.deepEqual(status.roots.report, [])
  assert.deepEqual(status.roots.backups, [join(home, 'data', 'backups')], 'only the data dir\'s own backups')
  assert.equal(status.last, null)
})

test('#150 hygieneLayout: system temp roots only on the canonical default data dir or with the explicit opt-in; never for one-shot / engine-less / test kernels', () => {
  const L = o => hygieneLayout({ home: '/h', systemRoots: () => ['/sys-tmp'], env: {}, platform: 'darwin', ...o })
  const def = { dataDir: '/h/.infinite-code/data', kernelHome: '/h/.infinite-code' }
  assert.deepEqual(L(def), { tempRoots: ['/sys-tmp'], reportRoots: ['/tmp'], backupDirs: ['/h/.infinite-code/backups'], startupDelayMs: 60_000 })
  const own = { dataDir: '/x/home/data', kernelHome: '/x/home' }
  assert.deepEqual(L(own), { tempRoots: [], reportRoots: [], backupDirs: ['/x/home/backups'], startupDelayMs: 60_000 },
    'a hand-started instance on its own home sweeps its own backups, never the host temp dirs')
  assert.deepEqual(L({ ...own, env: { INFINITE_CODE_HYGIENE_SYSTEM_TEMP: '1' } }).tempRoots, ['/sys-tmp'], 'explicit opt-in')
  assert.deepEqual(L({ ...def, env: { INFINITE_CODE_HYGIENE_SYSTEM_TEMP: '0' } }).tempRoots, [], 'explicit opt-out')
  assert.equal(L({ dataDir: '/x/elsewhere', kernelHome: '/h/.infinite-code' }), null)
  for (const off of [{ isRpcMode: true }, { noEngine: true }, { env: { NODE_TEST_CONTEXT: 'child-v8' } }]) {
    assert.equal(L({ ...def, ...off, env: { INFINITE_CODE_HYGIENE_SYSTEM_TEMP: '1', ...(off.env || {}) } }), null, JSON.stringify(off))
  }
})

test('#150 ~/.hermes (and $HERMES_HOME) is protected both ways: a dir that contains it is never removed', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const holder = registeredOld(join(temp, 'ic-hermeshome-AbC123'))
  const hermes = dir(join(holder, '.hermes'), { 'config.yaml': 'x' })
  const control = registeredOld(join(temp, 'ic-control-AbC123'), { f: 'x' })
  const db = openCoreDb({ dataDir: join(root, 'data') })
  t.after(() => db.close())
  const service = createHygieneService({ db, dataDir: join(root, 'data'), tempRoots: [temp], externalPaths: [hermes] })
  const rep = await service.sweep({ dryRun: false })
  assert.deepEqual(names(rep.temp.removed), ['ic-control-AbC123'])
  assert.deepEqual(rep.temp.skipped.map(s => [s.name, s.reason]), [['ic-hermeshome-AbC123', 'protected-contains']])
  assert.ok(existsSync(join(hermes, 'config.yaml')))
  assert.equal(existsSync(control), false)
  const defaults = createHygieneService({ db, dataDir: join(root, 'data') }).protection()
  const home = canonicalPath(join(homedir(), '.hermes'))
  assert.ok(defaults.contain.includes(home), 'default: an ancestor of ~/.hermes is refused')
  assert.ok(defaults.inside.includes(home), 'default: anything inside ~/.hermes is refused')
})

test('#150 startup, daily and manual sweeps never remove temp dirs registered to an active card (building / queued / reviewing); a finished card\'s go', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const core = hygieneCore(t, root, { tempRoots: [temp], startupDelayMs: 0 })
  const { db, orchestrator: o } = core
  // Everything below is synchronous, so it is in place before the delayed startup sweep fires.
  const project = db.createProject({ name: 'p', repoPath: dir(join(root, 'repo')) })
  const card = (title, phase, worktreePath = '') => {
    const td = db.createTodo({ projectId: project.id, title, kind: 'code' })
    db.updateTodo(td.id, { phase, worktreePath })
    return td.id
  }
  const wt = name => dir(join(root, 'wts', name))
  const building = card('building', 'building', wt('building'))
  const queued = card('queued', 'queued')
  card('reviewing', 'reviewing', wt('reviewing'))
  card('done', 'done', wt('done'))
  const dead = deadPid()
  const seed = (name, claim) => {
    const p = dir(join(temp, name), { f: 'x' })
    assert.ok(registerTemp({ path: p, kind: 'test-temp', pid: dead, now: Date.now() - HOUR, ...claim }))
    return p
  }
  const guarded = [
    seed('ic-a-building-AbC123', { worktree: join(root, 'wts', 'building') }),
    seed('ic-b-queued-AbC123', { todoId: queued }),
    seed('ic-c-reviewing-AbC123', { worktree: join(root, 'wts', 'reviewing') }),
  ]
  const finished = n => seed(`ic-d${n}-done-AbC123`, { worktree: join(root, 'wts', 'done') })
  const check = (rep, control, label) => {
    for (const p of guarded) assert.ok(existsSync(p), `${label}: ${p} kept`)
    assert.equal(existsSync(control), false, `${label}: the finished card's dir goes`)
    assert.equal(rep.temp.skippedReasons['card-active'], 3, `${label}: reported as card-active`)
  }
  const d1 = finished(1)
  await core.orchestrator.startupRecovery
  const deadline = Date.now() + 10_000
  while (!db.getKv('hygiene.last', null) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
  assert.equal(db.getKv('hygiene.last', null)?.reason, 'startup')
  check(db.getKv('hygiene.last', null), d1, 'startup')

  const d2 = finished(2)
  assert.equal((await o.tickMaintenance(Date.now())).ran, true)
  check(db.getKv('hygiene.last', null), d2, 'daily')

  const d3 = finished(3)
  check(await core.dispatchRpc('run-hygiene-sweep', { dryRun: false }), d3, 'manual')

  db.updateTodo(building, { phase: 'done' })
  const after = await core.dispatchRpc('run-hygiene-sweep', { dryRun: false })
  assert.equal(existsSync(guarded[0]), false, 'once its card is done the claim no longer protects it')
  assert.equal(after.temp.skippedReasons['card-active'], 2)
})

function fakeWorktree(root, name) {
  const wt = join(root, name)
  for (const rel of ['test/helpers/real-render.mjs', 'test/helpers/temp-dir.mjs', 'src/harness/cli-process.mjs',
    'src/shared/temp-registry.mjs', 'src/shared/safe-remove.mjs', 'src/lock.mjs']) {
    mkdirSync(dirname(join(wt, rel)), { recursive: true })
    copyFileSync(new URL(`../${rel}`, import.meta.url), join(wt, rel))
  }
  return realpathSync(wt)
}

async function runProducer(t, { wt, tmp, binary, mode }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('INFINITE_CODE_') && k !== 'NODE_TEST_CONTEXT'))
  const [port] = await freePorts(1)
  const child = spawn(process.execPath, [fileURLToPath(new URL('./helpers/k150-producer.mjs', import.meta.url)), JSON.stringify({
    tempDir: pathToFileURL(join(wt, 'test/helpers/temp-dir.mjs')).href,
    realRender: pathToFileURL(join(wt, 'test/helpers/real-render.mjs')).href,
    binary, port, mode,
  })], { env: { ...env, TMPDIR: tmp }, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { try { child.kill('SIGKILL') } catch {} })
  let err = ''
  child.stderr.on('data', c => { err += c })
  const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  const made = await new Promise((resolve, reject) => {
    let out = ''
    child.stdout.on('data', c => { out += c; if (out.includes('\n')) resolve(JSON.parse(out.split('\n')[0])) })
    exit.then(() => reject(new Error(`producer exited early: ${err}`)))
  })
  // The browser is detached (own process group) and outlives the producer: kill it however the test ends, or a
  // failed assertion leaves an orphaned fake browser behind.
  if (mode !== 'clean' && made.browserPid) t.after(() => { try { process.kill(-made.browserPid, 'SIGKILL') } catch {} })
  return { child, made, exit }
}

const gone = pid => { try { process.kill(pid, 0); return false } catch (e) { return e.code === 'ESRCH' } }

// A fake Chromium (test/helpers/fake-chromium.cjs) that keeps its singleton dir at <tmp>/com.google.chrome.for.testing.<name>.
function fakeChromiumBinary(root, tmp, name) {
  const fake = fileURLToPath(new URL('./helpers/fake-chromium.cjs', import.meta.url))
  const bin = join(root, `fake-${name}`)
  writeFileSync(bin, `#!/usr/bin/env node\nprocess.env.IC_FAKE_CHROMIUM_MODE='success'\nprocess.env.IC_FAKE_CHROMIUM_MARKER=${JSON.stringify(join(root, `${name}.marker`))}\n`
    + `process.env.IC_FAKE_CHROMIUM_SINGLETON=${JSON.stringify(join(tmp, `com.google.chrome.for.testing.${name}`))}\nrequire(${JSON.stringify(fake)})\n`, { mode: 0o755 })
  return bin
}

test('#150 end to end: the real helpers (ACP temp root, render root, Chromium singleton) register what they create, unregister on a normal end, and a killed producer\'s leftovers go when its card ends', async t => {
  const root = mkRoot(t)
  const tmp = dir(join(root, 'tmp'))
  const wt = fakeWorktree(root, 'wt')
  const binary = name => fakeChromiumBinary(root, tmp, name)

  // Normal end: every registration the helpers made is dropped again.
  const clean = await runProducer(t, { wt, tmp, binary: binary('Cln123'), mode: 'clean' })
  assert.deepEqual(await clean.exit, { code: 0, signal: null })
  for (const p of [clean.made.acp, clean.made.render, join(tmp, 'com.google.chrome.for.testing.Cln123')]) assert.equal(existsSync(p), false)
  assert.deepEqual(readTempRegistry(tmp), [], 'unregistered on a normal end')

  // Killed: the leftovers stay registered under this worktree.
  const held = await runProducer(t, { wt, tmp, binary: binary('Hld123'), mode: 'hold' })
  const singleton = join(tmp, 'com.google.chrome.for.testing.Hld123')
  const entries = readTempRegistry(tmp).filter(e => e.valid).map(e => e.entry)
  assert.deepEqual(entries.map(e => [basename(e.path), e.kind]).sort(), [
    [basename(held.made.acp), 'test-temp'], [basename(held.made.render), 'render-root'], ['com.google.chrome.for.testing.Hld123', 'chrome-singleton'],
  ].sort())
  assert.ok(entries.every(e => e.worktree === wt), 'every entry carries the producer worktree')
  held.child.kill('SIGKILL')
  await held.exit
  try { process.kill(-held.made.browserPid, 'SIGKILL') } catch {}
  const deadline = Date.now() + 10_000
  while (!gone(held.made.browserPid) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
  for (const p of [held.made.acp, held.made.render, singleton]) assert.ok(existsSync(p), `${p} left behind by the kill`)

  const core = hygieneCore(t, join(root, 'kernel'), { tempRoots: [tmp] })
  const { db, orchestrator: o } = core
  const project = db.createProject({ name: 'p', repoPath: dir(join(root, 'repo')) })
  const td = db.createTodo({ projectId: project.id, title: 'producer', kind: 'code' })
  db.updateTodo(td.id, { phase: 'building', worktreePath: wt })
  await o.closeTodo({ todoId: td.id })
  await o.flushCardHygiene()
  for (const p of [held.made.acp, held.made.render, singleton]) assert.equal(existsSync(p), false, `${p} cleaned when the card ended`)
  assert.deepEqual(readTempRegistry(tmp), [])
})

// The browser is detached (its own process group), so it keeps running when the test process that launched it is
// killed. Its render root and singleton dir are still in use: neither the card's terminal cleanup nor an aged global
// sweep may touch them until the browser has exited.
test('#150 parent killed, browser still running: card cleanup and an aged sweep keep the render root and the singleton dir; both go once the browser exits', async t => {
  const root = mkRoot(t)
  const tmp = dir(join(root, 'tmp'))
  const wt = fakeWorktree(root, 'wt')
  const held = await runProducer(t, { wt, tmp, binary: fakeChromiumBinary(root, tmp, 'Brw123'), mode: 'hold' })
  const { browserPid: browser, producerPid: producer, render, acp } = held.made
  const singleton = join(tmp, 'com.google.chrome.for.testing.Brw123')
  const group = process.platform !== 'win32'
  const holdersOf = path => readTempRegistry(tmp).find(e => e.entry?.path === path)?.entry.holders
  assert.deepEqual(holdersOf(render), [{ pid: producer, group: false }, { pid: browser, group }],
    'the render root is held by the test process and the browser; registering the root again afterwards kept both')
  assert.deepEqual(holdersOf(singleton), [{ pid: browser, group }])

  held.child.kill('SIGKILL')
  await held.exit
  assert.ok(isProcessAlive(browser), 'the browser outlives the killed test process')

  const core = hygieneCore(t, join(root, 'kernel'), { tempRoots: [tmp] })
  const { db, orchestrator: o } = core
  const project = db.createProject({ name: 'p', repoPath: dir(join(root, 'repo')) })
  const td = db.createTodo({ projectId: project.id, title: 'producer', kind: 'code' })
  db.updateTodo(td.id, { phase: 'building', worktreePath: wt })
  await o.closeTodo({ todoId: td.id })
  await o.flushCardHygiene()
  const row = db.getKv('hygiene.cards', [])[0]
  assert.deepEqual([row.removed, row.skipped], [1, { 'active-pid': 2 }], 'card cleanup: only the ACP root (held by the dead test process alone) goes')
  assert.equal(existsSync(acp), false)
  for (const p of [render, singleton]) assert.ok(existsSync(p), `${basename(p)} kept while the browser runs`)

  const aged = { roots: [tmp], now: Date.now() + 3 * DAY, minAgeMs: DAY, registeredMinAgeMs: 0 }
  const sweep = await sweepTemp(aged)
  assert.deepEqual(sweep.skipped.map(s => [s.name, s.reason]).sort(), [[basename(render), 'active-pid'], [basename(singleton), 'active-pid']].sort())
  assert.equal(sweep.removed.length, 0, 'an aged global sweep keeps them too')
  for (const p of [render, singleton]) assert.ok(existsSync(p))

  process.kill(-browser, 'SIGKILL')
  assert.ok(await waitUntil(() => gone(browser) && !processGroupAlive(browser)), 'the browser has exited')
  const after = await sweepTemp(aged)
  assert.deepEqual(names(after.removed), [basename(render), basename(singleton)].sort(), 'reclaimed once the browser is gone')
  assert.deepEqual(readTempRegistry(tmp), [])
})

// #218: when a test process is terminated by SIGTERM (as gate-runner does on timeout/abort, or Ctrl-C / worker
// cancellation) or exits abruptly via process.exit(), real-render must stop its detached Chromium process group so the
// browser cannot stay orphaned and block #150 hygiene reclamation with active-pid forever.
test('#218 parent killed by SIGTERM or abrupt exit: real-render stops the detached browser so card cleanup and sweep reclaim its roots', { skip: process.platform === 'win32' && 'POSIX signals' }, async t => {
  const root = mkRoot(t)
  const tmp = dir(join(root, 'tmp'))
  const wt = fakeWorktree(root, 'wt')

  // 1) SIGTERM: detached browser is stopped and its singleton cleaned before exit; card cleanup reclaims both roots.
  const held = await runProducer(t, { wt, tmp, binary: fakeChromiumBinary(root, tmp, 'Trm123'), mode: 'hold' })
  const { browserPid: browser, render, acp } = held.made
  const singleton = join(tmp, 'com.google.chrome.for.testing.Trm123')
  assert.ok(isProcessAlive(browser), 'browser is running before SIGTERM')
  assert.ok(existsSync(singleton), 'singleton dir exists before SIGTERM')

  held.child.kill('SIGTERM')
  const exit = await held.exit
  assert.equal(exit.signal, 'SIGTERM', 'producer preserves SIGTERM exit signal')
  assert.ok(await waitUntil(() => gone(browser) && !processGroupAlive(browser), 5000),
    'detached browser process group must be stopped when producer gets SIGTERM')
  assert.equal(existsSync(singleton), false, 'browser singleton dir cleaned during SIGTERM teardown')

  // 2) Abrupt process.exit(1): exit hook stops the detached browser so the aged sweep reclaims render + singleton.
  const exited = await runProducer(t, { wt, tmp, binary: fakeChromiumBinary(root, tmp, 'Ext123'), mode: 'exit' })
  assert.equal((await exited.exit).code, 1)
  assert.ok(await waitUntil(() => gone(exited.made.browserPid) && !processGroupAlive(exited.made.browserPid), 5000),
    'detached browser process group must be stopped on abrupt process.exit')

  const core = hygieneCore(t, join(root, 'kernel'), { tempRoots: [tmp] })
  const { db, orchestrator: o } = core
  const project = db.createProject({ name: 'p', repoPath: dir(join(root, 'repo')) })
  const td = db.createTodo({ projectId: project.id, title: 'sigterm-producer', kind: 'code' })
  db.updateTodo(td.id, { phase: 'building', worktreePath: wt })
  await o.closeTodo({ todoId: td.id })
  await o.flushCardHygiene()
  const row = db.getKv('hygiene.cards', [])[0]
  assert.equal(row.removed, 5, 'card cleanup immediately reclaims all roots from SIGTERM and abrupt-exit producers')
  assert.equal(row.skipped, undefined)
  for (const p of [acp, render, singleton, exited.made.acp, exited.made.render, join(tmp, 'com.google.chrome.for.testing.Ext123')]) {
    assert.equal(existsSync(p), false, `${basename(p)} reclaimed`)
  }
  assert.deepEqual(readTempRegistry(tmp), [])
})

// #218: registerRenderRoot / trackChromeSingleton must canonicalize caller-supplied tempRoots (e.g. macOS /var vs
// /private/var or symlinked TMPDIR aliases) so browser holders and singletons are never silently dropped.
test('#218 launchChromium canonicalizes symlinked tempRoots before registering render-root and chrome-singleton', { skip: process.platform === 'win32' && 'POSIX symlinks' }, async () => {
  await runChromeSymlinkTempRootsProbe()
})

// #150: every system temp dir a test, test helper or fixture creates goes through the registering helpers
// (makeTempRoot / tempDir), so a run killed before its own cleanup leaves roots the hygiene sweep can reclaim. These
// files are the only exceptions, each on purpose (test/helpers/temp-dir.mjs, the registering helper itself, takes its
// base as a parameter and is not one of them):
const TEST_TEMP_EXCLUDED = {
  'test/helpers/evidence-out.mjs': 'opt-in evidence output (IC_*_EVIDENCE=1) in a checkout without evidence/: kept for inspection after the run',
  'test/helpers/k150-producer.mjs': 'models a script that hands its root to launchChromium, which registers it (render-root): the end-to-end test asserts that path',
}

// The text of the argument list that starts at `i` (just past an opening parenthesis).
function argsAt(src, i) {
  let depth = 1
  let j = i
  while (j < src.length && depth) {
    if (src[j] === '(') depth += 1
    else if (src[j] === ')') depth -= 1
    j += 1
  }
  return src.slice(i, j - 1)
}

test('#150 wiring: every test, helper and fixture under test/ creates its system temp dirs through the registering helpers (owned prefixes); the exclusions are explicit and current', t => {
  const repo = fileURLToPath(new URL('../', import.meta.url))
  const walk = d => readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]))
  const files = walk(join(repo, 'test')).filter(f => /\.(?:mjs|cjs|js)$/.test(f)).map(f => relative(repo, f).split('\\').join('/'))
  const SYSTEM_BASE = /tmpdir\(\)|TMPDIR|['"`]\/tmp\b/
  const direct = {}
  const prefixes = []
  let wrapperCount = 0
  for (const f of files) {
    const src = readFileSync(join(repo, f), 'utf8')
    for (const m of src.matchAll(/\bmkdtemp(?:Sync)?\s*\(/g)) {
      if (!SYSTEM_BASE.test(argsAt(src, m.index + m[0].length))) continue // under another dir (a fixture root, a data dir …)
      ;(direct[f] ||= []).push(src.slice(0, m.index).split('\n').length)
    }
    // Local wrappers (`const tmp = prefix => makeTempRoot(prefix)`, `function makeTempDir(prefix = 'ic-x-') { … }`)
    // pass their callers' prefixes through: those literals count too.
    const wrappers = new Set(['makeTempRoot', 'tempDir'])
    for (const m of src.matchAll(/(?:const|let)\s+(\w+)\s*=\s*\(?\s*(\w+)(?:\s*=\s*'[^']*')?\s*\)?\s*=>\s*(?:realpathSync(?:\.native)?\()?makeTempRoot\(\s*\2\b/g)) {
      wrappers.add(m[1])
      wrapperCount += 1
    }
    for (const m of src.matchAll(/function\s+(\w+)\s*\(\s*(\w+)(?:\s*=\s*'([^']*)')?\s*\)\s*\{[^}]*?makeTempRoot\(\s*\2\b/g)) {
      wrappers.add(m[1])
      wrapperCount += 1
      if (m[3] !== undefined) prefixes.push(`${f}:${m[3]}`)
    }
    for (const name of wrappers) {
      for (const m of src.matchAll(new RegExp(String.raw`\b${name}\(\s*(?:t\w*\s*,\s*)?'([^']*)'`, 'g'))) prefixes.push(`${f}:${m[1]}`)
    }
  }
  assert.ok(wrapperCount >= 12, `local wrappers seen: ${wrapperCount}`)
  assert.deepEqual(Object.keys(direct).sort(), Object.keys(TEST_TEMP_EXCLUDED).sort(),
    `system temp dirs made with plain mkdtemp outside the exclusion list: ${JSON.stringify(direct)}`)
  assert.ok(prefixes.length > 200, `the scan sees the converted call sites (${prefixes.length})`)
  for (const p of prefixes) assert.match(p.slice(p.lastIndexOf(':') + 1), /^(?:ic|infinite-code|wishrun)-(?:[A-Za-z0-9_-]*-)?$/, `${p}: an owned prefix`)
  // The helper refuses a prefix whose roots it could register but never reclaim (under an isolated base: a helper that
  // wrongly accepted it must not leave anything in the system temp dir).
  const base = mkRoot(t)
  for (const bad of ['k62-', 'ic win83-', 'infinite-code-render-x-']) assert.throws(() => makeTempRoot(bad, { base }), /owned temp name/, bad)
  assert.deepEqual(readdirSync(base), [])
})

// What a converted test does (makeTempRoot at module or test level, tempDir(t, …) inside a test), run under the real
// test runner and SIGKILLed before any cleanup: the roots stay registered to the dead test process and the next sweep
// past the registration age reclaims them; while the process runs they are kept.
test('#150 a test that creates its roots the converted way and is SIGKILLed leaves registered roots that a later sweep reclaims', { skip: process.platform === 'win32' && 'POSIX process groups' }, async t => {
  const root = mkRoot(t)
  const tmp = dir(join(root, 'tmp'))
  const marker = join(root, 'made.json')
  const fixture = join(root, 'killed.test.mjs')
  writeFileSync(fixture, [
    "import { test } from 'node:test'",
    "import { renameSync, writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    `import { makeTempRoot, tempDir } from ${JSON.stringify(new URL('./helpers/temp-dir.mjs', import.meta.url).href)}`,
    "const direct = makeTempRoot('ic-k150-direct-')",
    "test('held until killed', async t => {",
    "  const { root: viaT } = tempDir(t, 'ic-k150-tdir-')",
    "  for (const d of [direct, viaT]) writeFileSync(join(d, 'work.bin'), 'x')",
    `  writeFileSync(${JSON.stringify(`${marker}.tmp`)}, JSON.stringify({ direct, viaT, pid: process.pid }))`,
    `  renameSync(${JSON.stringify(`${marker}.tmp`)}, ${JSON.stringify(marker)})`,
    '  setInterval(() => {}, 1000)',
    '  await new Promise(() => {})',
    '})',
  ].join('\n'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('INFINITE_CODE_') && k !== 'NODE_TEST_CONTEXT'))
  const child = spawn(process.execPath, ['--test', fixture], { env: { ...env, TMPDIR: tmp }, stdio: 'ignore', detached: true })
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} })
  const exit = new Promise(resolve => child.once('exit', resolve))
  assert.ok(await waitUntil(() => existsSync(marker), 30_000), 'the fixture test made its roots')
  const made = JSON.parse(readFileSync(marker, 'utf8'))
  const roots = [made.direct, made.viaT].map(p => realpathSync(p))
  const entries = readTempRegistry(tmp).filter(e => e.valid).map(e => e.entry)
  assert.deepEqual(entries.map(e => e.path).sort(), [...roots].sort())
  const repo = canonicalPath(fileURLToPath(new URL('../', import.meta.url)))
  for (const e of entries) assert.deepEqual([e.kind, e.holders, e.worktree], ['test-temp', [{ pid: made.pid, group: false }], repo])
  const later = { roots: [tmp], now: Date.now() + 11 * 60 * 1000 } // past the default 10-minute registration age
  const live = await sweepTemp(later)
  assert.deepEqual(live.skipped.map(s => s.reason), ['active-pid', 'active-pid'], 'kept while the test process runs')

  process.kill(-child.pid, 'SIGKILL')
  await exit
  assert.ok(await waitUntil(() => !isProcessAlive(made.pid)), 'the test process is gone')
  for (const p of roots) assert.ok(existsSync(join(p, 'work.bin')), `${basename(p)} left behind by the kill`)
  const swept = await sweepTemp(later)
  assert.deepEqual(names(swept.removed), roots.map(p => basename(p)).sort(), 'reclaimed by the next sweep')
  for (const p of roots) assert.equal(existsSync(p), false)
  assert.deepEqual(readTempRegistry(tmp), [])
})

// The gate's node shim (a temp dir registered under the gate child's process group) is only unregistered once it is
// really gone. Here the gate command leaves a read-only dir inside the shim, so its removal fails: the registration
// stays, the failure is on the gate result, a sweep cannot remove it either while it stays locked, and once it can, the
// sweep reclaims it.
test('#150 gate shim: a failed removal keeps the registration and is reported on the result; the sweep reclaims the shim once it can; a clean run leaves nothing', { skip: (UID === 0 && 'root ignores permissions') || (process.platform === 'win32' && 'POSIX shim') }, async t => {
  const root = mkRoot(t)
  const tmp = dir(join(root, 'tmp'))
  const project = dir(join(root, 'project'), { '.node-version': '1.2.3\n' })
  // The only Node 1.2.3 on this machine: the gate must shim it onto PATH.
  const bin = dir(join(root, 'bin'))
  writeFileSync(join(bin, 'node'), '#!/bin/sh\necho v1.2.3\n', { mode: 0o755 })
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH || ''}` }
  const savedTmp = process.env.TMPDIR
  process.env.TMPDIR = tmp // os.tmpdir(): where the gate makes its shim
  t.after(() => {
    if (savedTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = savedTmp
  })
  const shims = () => readdirSync(tmp).filter(n => n.startsWith('ic-gate-node-'))

  const clean = await runDeterministicTestGate({ command: 'test -L "$(dirname "$(command -v node)")/node"', cwd: project, env, timeoutMs: 15000 })
  assert.deepEqual([clean.exitCode, clean.nodeVersion, clean.shimCleanup], [0, 'v1.2.3', undefined], clean.summary)
  assert.deepEqual([shims(), readTempRegistry(tmp)], [[], []], 'a clean run removes the shim and its registration')

  const lockShim = 'd=$(dirname "$(command -v node)") && mkdir "$d/locked" && : > "$d/locked/held" && chmod 500 "$d/locked"'
  const res = await runDeterministicTestGate({ command: lockShim, cwd: project, env, timeoutMs: 15000 })
  assert.equal(res.exitCode, 0, res.summary)
  assert.deepEqual([res.shimCleanup?.removed, res.shimCleanup?.registration], [false, 'kept'])
  assert.match(res.shimCleanup.error, /EACCES|EPERM|ENOTEMPTY/)
  const [shim] = shims()
  assert.ok(shim, 'the shim dir is still there')
  const entries = readTempRegistry(tmp)
  assert.deepEqual(entries.map(e => [e.valid, e.entry.kind, basename(e.entry.path)]), [[true, 'gate-shim', shim]], 'its registration is kept')
  assert.equal(entries[0].entry.holders[0].group, true, 'held by the gate child\'s process group')

  const locked = join(tmp, shim, 'locked')
  try {
    const stuck = await sweepTemp({ roots: [tmp], registeredMinAgeMs: 0 })
    assert.deepEqual(stuck.errors.map(e => [e.name, e.reason]), [[shim, 'remove-failed']])
    assert.equal(readTempRegistry(tmp).length, 1, 'still registered after a failed sweep')
  } finally {
    chmodSync(locked, 0o700)
  }
  const swept = await sweepTemp({ roots: [tmp], registeredMinAgeMs: 0 })
  assert.deepEqual(names(swept.removed), [shim])
  assert.deepEqual([shims(), readTempRegistry(tmp)], [[], []])
})

test('#150 wiring: the ACP test helper creates its temp roots through the registering helper', () => {
  const src = readFileSync(new URL('./harness-acp.test.mjs', import.meta.url), 'utf8')
  assert.match(src, /const tempDir = \(\) => makeTempRoot\('infinite-code-acp-'\)/)
  assert.doesNotMatch(src, /mkdtempSync\([^)]*'infinite-code-acp-'/, 'no unregistered mkdtemp for ACP roots')
})

// ── #233: 门禁与受管测试临时根（带卡号前缀 + 归属登记 + 退出自删） ──────────────────────────────────────────────────

test('#233 buildCardTempPrefix, inferCardNumberFromPath & makeRegisteredTemp: card tag sanitization, safe chars, owned-only enforcement', t => {
  assert.equal(parseCardNumber(233), 233)
  assert.equal(parseCardNumber('233'), 233)
  assert.equal(parseCardNumber('#233'), 233)
  assert.equal(parseCardNumber('k233'), 233)
  assert.equal(parseCardNumber('K42'), 42)
  for (const bad of [0, -1, 1.5, '', 'td-00000000', 'k0', null, undefined]) assert.equal(parseCardNumber(bad), null, String(bad))

  assert.equal(inferCardNumberFromPath('/tmp/worktrees/proj-00000000-233-3550'), 233)
  assert.equal(inferCardNumberFromPath('/tmp/plain', 'infinite-code/proj-00000000-233'), 233)
  assert.equal(inferCardNumberFromPath('/tmp/plain', 'main'), null)

  const cases = [
    [{ todoNumber: 233 }, 'ic-k233-gate-'],
    [{ todoNumber: 'k42', role: 'test' }, 'ic-k42-test-'],
    [{ todoId: 'td-00000000' }, 'ic-td-00000000-gate-'],
    [{ todoNumber: 233, todoId: 'td-00000000' }, 'ic-k233-gate-'],
    [{ todoId: '../../etc/passwd?a=b c' }, 'ic-etc-passwd-a-b-c-gate-'],
    [{ todoId: 'npx-cache' }, 'ic-card-npx-cache-gate-'],
    [{ todoId: 'gate', role: 'node' }, 'ic-card-gate-node-'],
    [{ brand: 'infinite-code', todoId: 'render' }, 'infinite-code-card-render-gate-'],
    [{ todoId: '///...' }, 'ic-gate-'],
    [{}, 'ic-gate-'],
  ]
  for (const [input, expected] of cases) {
    const prefix = buildCardTempPrefix(input)
    assert.equal(prefix, expected, JSON.stringify(input))
    assert.match(prefix, /^[A-Za-z0-9_-]+-$/, `${prefix}: safe chars only`)
    assert.equal(OWNED_TEMP_NAME.test(`${prefix}AbC123`), true, `${prefix}: owned shape`)
    assert.equal(EXCLUDED_TEMP_NAME.test(prefix), false, `${prefix}: not excluded`)
    assert.notEqual(prefix, 'ic-gate-node-', `${prefix}: distinct from gate node shim`)
  }

  const base = mkRoot(t)
  for (const bad of ['k233-', 'tmp.', 'ic-npx-cache-', 'infinite-code-render-x-', 'ic bad-']) {
    assert.throws(() => makeRegisteredTemp(bad, { base }), /owned temp name/, bad)
  }
  assert.deepEqual(readdirSync(base), [], 'rejected prefixes create nothing')
  const created = makeRegisteredTemp('ic-k233-script-', { base, worktree: base, todoId: 'td-233' })
  const [entry] = readTempRegistry(base)
  assert.equal(entry.valid, true)
  assert.deepEqual([entry.entry.kind, entry.entry.todoId, entry.entry.worktree], ['script-temp', 'td-233', base])
  rmSync(created, { recursive: true, force: true })
  releaseGoneTemps()
  assert.deepEqual(readTempRegistry(base), [])
})

test('#233 gate temp lifecycle: card-prefixed TMPDIR registered during run, cleaned on pass/fail/timeout/abort/concurrent runs, bystanders untouched, cleanup failure kept & reclaimed', async t => {
  const root = mkRoot(t)
  const tempBase = dir(join(root, 'tmp'))
  const wt = dir(join(root, 'wt'))
  // Bystander entries that gate cleanup must never touch: shared npx cache, render lock, unrelated session dir.
  const npxCache = dir(join(tempBase, 'ic-npx-cache-demo'), { keep: 'cache' })
  const renderLock = dir(join(tempBase, 'infinite-code-render-999-abcdef012345.lock'), { owner: 'live' })
  const otherDir = dir(join(tempBase, 'other-session-dir'), { note: 'untouched' })
  const assertBystandersIntact = label => {
    assert.equal(readFileSync(join(npxCache, 'keep'), 'utf8'), 'cache', `${label}: npx cache intact`)
    assert.equal(readFileSync(join(renderLock, 'owner'), 'utf8'), 'live', `${label}: render lock intact`)
    assert.equal(readFileSync(join(otherDir, 'note'), 'utf8'), 'untouched', `${label}: unrelated dir intact`)
  }
  const gateEntries = () => readdirSync(tempBase).filter(n => n.startsWith('ic-k233-') || n.startsWith('ic-td-'))

  // 1) Pass: inspect live registration while gate is still running (deterministic file barrier, no wall-clock race).
  const readyFile = join(root, 'pass.ready')
  const goFile = join(root, 'pass.go')
  const passScript = join(wt, 'pass.mjs')
  writeFileSync(passScript, [
    "import { existsSync, renameSync, writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    "writeFileSync(join(process.env.TMPDIR, 'probe.txt'), 'ok')",
    `writeFileSync(${JSON.stringify(`${readyFile}.tmp`)}, JSON.stringify({ tmp: process.env.TMPDIR }))`,
    `renameSync(${JSON.stringify(`${readyFile}.tmp`)}, ${JSON.stringify(readyFile)})`,
    `while (!existsSync(${JSON.stringify(goFile)})) await new Promise(r => setTimeout(r, 20))`,
    "console.log('pass-ok')",
  ].join('\n'))
  const passPromise = runDeterministicTestGate({
    command: `node ${JSON.stringify(passScript)}`,
    cwd: wt,
    tempBase,
    todoId: 'td-233',
    todoNumber: 233,
    timeoutMs: 15_000,
  })
  assert.ok(await waitUntil(() => existsSync(readyFile), 10_000), 'pass gate reached barrier')
  const { tmp: passTmp } = JSON.parse(readFileSync(readyFile, 'utf8'))
  assert.equal(canonicalPath(dirname(passTmp)), tempBase, 'gate TMPDIR lives under tempBase')
  assert.match(basename(passTmp), /^ic-k233-gate-[A-Za-z0-9]{6}$/)
  const liveReg = readTempRegistry(tempBase)
  assert.equal(liveReg.length, 1)
  assert.equal(liveReg[0].valid, true)
  assert.deepEqual(
    [liveReg[0].entry.kind, liveReg[0].entry.todoId, liveReg[0].entry.worktree, liveReg[0].entry.holders[0].group],
    ['test-temp', 'td-233', canonicalPath(wt), process.platform !== 'win32'],
  )
  writeFileSync(goFile, '1')
  const pass = await passPromise
  assert.deepEqual([pass.exitCode, pass.tempCleanup], [0, undefined], pass.summary)
  assert.equal(existsSync(passTmp), false, 'cleaned on pass')
  assert.deepEqual([gateEntries(), readTempRegistry(tempBase)], [[], []])
  assertBystandersIntact('after pass')

  // 2) Fail (non-zero exit): temp dir still cleaned and unregistered.
  const failMarker = join(root, 'fail.txt')
  const failScript = join(wt, 'fail.mjs')
  writeFileSync(failScript, [
    "import { writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    "writeFileSync(join(process.env.TMPDIR, 'x'), '1')",
    `writeFileSync(${JSON.stringify(failMarker)}, process.env.TMPDIR)`,
    'process.exit(1)',
  ].join('\n'))
  const fail = await runDeterministicTestGate({
    command: `node ${JSON.stringify(failScript)}`,
    cwd: wt,
    tempBase,
    todoId: 'td-233',
    todoNumber: 233,
    timeoutMs: 10_000,
  })
  const failTmp = readFileSync(failMarker, 'utf8')
  assert.equal(fail.exitCode, 1)
  assert.match(basename(failTmp), /^ic-k233-gate-[A-Za-z0-9]{6}$/)
  assert.equal(existsSync(failTmp), false, 'cleaned on failure')
  assert.deepEqual([gateEntries(), readTempRegistry(tempBase)], [[], []])

  // 3) Timeout (rc=124): temp dir cleaned and unregistered after timeout kill.
  const toMarker = join(root, 'timeout.txt')
  const toScript = join(wt, 'timeout.mjs')
  writeFileSync(toScript, [
    "import { writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    "writeFileSync(join(process.env.TMPDIR, 't'), '1')",
    `writeFileSync(${JSON.stringify(toMarker)}, process.env.TMPDIR)`,
    'setTimeout(() => {}, 30000)',
  ].join('\n'))
  const timed = await runDeterministicTestGate({
    command: `node ${JSON.stringify(toScript)}`,
    cwd: wt,
    tempBase,
    todoId: 'td-233',
    todoNumber: 233,
    timeoutMs: 350,
  })
  const timedTmp = readFileSync(toMarker, 'utf8')
  assert.deepEqual([timed.timedOut, timed.exitCode], [true, 124])
  assert.match(basename(timedTmp), /^ic-k233-gate-[A-Za-z0-9]{6}$/)
  assert.equal(existsSync(timedTmp), false, 'cleaned on timeout')
  assert.deepEqual([gateEntries(), readTempRegistry(tempBase)], [[], []])

  // 4) Abort (rc=130) with todoId-only tag (no todoNumber).
  const abReady = join(root, 'abort.ready')
  const abScript = join(wt, 'abort.mjs')
  writeFileSync(abScript, [
    "import { renameSync, writeFileSync } from 'node:fs'",
    `writeFileSync(${JSON.stringify(`${abReady}.tmp`)}, process.env.TMPDIR)`,
    `renameSync(${JSON.stringify(`${abReady}.tmp`)}, ${JSON.stringify(abReady)})`,
    'setTimeout(() => {}, 30000)',
  ].join('\n'))
  const controller = new AbortController()
  const abPromise = runDeterministicTestGate({
    command: `node ${JSON.stringify(abScript)}`,
    cwd: wt,
    tempBase,
    todoId: 'td-ab12',
    signal: controller.signal,
    timeoutMs: 15_000,
  })
  assert.ok(await waitUntil(() => existsSync(abReady), 10_000), 'abort gate started')
  const abortTmp = readFileSync(abReady, 'utf8')
  controller.abort()
  const aborted = await abPromise
  assert.deepEqual([aborted.aborted, aborted.exitCode], [true, 130])
  assert.match(basename(abortTmp), /^ic-td-ab12-gate-[A-Za-z0-9]{6}$/)
  assert.equal(existsSync(abortTmp), false, 'cleaned on abort')
  assert.deepEqual([gateEntries(), readTempRegistry(tempBase)], [[], []])

  // 5) Concurrent same-card runs never collide on temp root name and both clean up cleanly.
  const c1Ready = join(root, 'c1.ready')
  const c2Ready = join(root, 'c2.ready')
  const cGo = join(root, 'c.go')
  const writeConcScript = (name, ready) => {
    const file = join(wt, name)
    writeFileSync(file, [
      "import { existsSync, renameSync, writeFileSync } from 'node:fs'",
      `writeFileSync(${JSON.stringify(`${ready}.tmp`)}, process.env.TMPDIR)`,
      `renameSync(${JSON.stringify(`${ready}.tmp`)}, ${JSON.stringify(ready)})`,
      `while (!existsSync(${JSON.stringify(cGo)})) await new Promise(r => setTimeout(r, 20))`,
    ].join('\n'))
    return `node ${JSON.stringify(file)}`
  }
  const [p1, p2] = [
    runDeterministicTestGate({ command: writeConcScript('c1.mjs', c1Ready), cwd: wt, tempBase, todoId: 'td-233', todoNumber: 233, timeoutMs: 15_000 }),
    runDeterministicTestGate({ command: writeConcScript('c2.mjs', c2Ready), cwd: wt, tempBase, todoId: 'td-233', todoNumber: 233, timeoutMs: 15_000 }),
  ]
  assert.ok(await waitUntil(() => existsSync(c1Ready) && existsSync(c2Ready), 10_000), 'both concurrent gates running')
  const [t1, t2] = [readFileSync(c1Ready, 'utf8'), readFileSync(c2Ready, 'utf8')]
  assert.notEqual(t1, t2, 'same-card concurrent runs get distinct temp roots')
  assert.equal(readTempRegistry(tempBase).length, 2, 'both concurrent runs registered')
  writeFileSync(cGo, '1')
  const [r1, r2] = await Promise.all([p1, p2])
  assert.deepEqual([r1.exitCode, r2.exitCode], [0, 0])
  assert.deepEqual([gateEntries(), readTempRegistry(tempBase)], [[], []])
  assertBystandersIntact('after concurrent runs')

  // 6) Cleanup failure (locked subdir) keeps registration and reports tempCleanup; sweep reclaims once unlocked.
  if (UID !== 0 && process.platform !== 'win32') {
    const lockMarker = join(root, 'lock.txt')
    const lockCmd = `d="$TMPDIR" && printf '%s' "$d" > ${JSON.stringify(lockMarker)} && mkdir "$d/locked" && : > "$d/locked/held" && chmod 500 "$d/locked"`
    const lockedRes = await runDeterministicTestGate({ command: lockCmd, cwd: wt, tempBase, todoId: 'td-233', todoNumber: 233, timeoutMs: 15_000 })
    const lockedTmp = readFileSync(lockMarker, 'utf8')
    assert.equal(lockedRes.exitCode, 0, lockedRes.summary)
    assert.deepEqual([lockedRes.tempCleanup?.removed, lockedRes.tempCleanup?.registration], [false, 'kept'])
    assert.match(lockedRes.tempCleanup.error, /EACCES|EPERM|ENOTEMPTY/)
    assert.ok(existsSync(lockedTmp), 'locked gate temp root kept on disk')
    const kept = readTempRegistry(tempBase)
    assert.deepEqual(kept.map(e => [e.valid, e.entry.kind, basename(e.entry.path), e.entry.todoId]), [[true, 'test-temp', basename(lockedTmp), 'td-233']])
    try {
      const stuck = await sweepTemp({ roots: [tempBase], registeredMinAgeMs: 0 })
      assert.deepEqual(stuck.errors.map(e => [e.name, e.reason]), [[basename(lockedTmp), 'remove-failed']])
      assert.equal(readTempRegistry(tempBase).length, 1, 'registration kept after failed sweep')
    } finally {
      chmodSync(join(lockedTmp, 'locked'), 0o700)
    }
    const swept = await sweepTemp({ roots: [tempBase], registeredMinAgeMs: 0 })
    assert.deepEqual(names(swept.removed), [basename(lockedTmp)])
    assert.deepEqual([gateEntries(), readTempRegistry(tempBase)], [[], []])
    assertBystandersIntact('after locked reclaim')
  }
})

test('#233 gate parent SIGKILLed mid-run: child process group keeps card-prefixed temp root alive until killed, then card cleanup reclaims it', { skip: process.platform === 'win32' && 'POSIX process groups' }, async t => {
  const root = mkRoot(t)
  const tmp = dir(join(root, 'tmp'))
  const wt = dir(join(root, 'wt'))
  const marker = join(root, 'gate-sigkill.json')
  const runner = join(root, 'run-gate.mjs')
  writeFileSync(runner, [
    `import { runDeterministicTestGate } from ${JSON.stringify(new URL('../src/core/gate-runner.mjs', import.meta.url).href)}`,
    `const cmd = ${JSON.stringify(`sleep 60 & echo "$TMPDIR|$$" > ${marker}.tmp && mv ${marker}.tmp ${marker} && wait`)}`,
    `await runDeterministicTestGate({ command: cmd, cwd: ${JSON.stringify(wt)}, tempBase: ${JSON.stringify(tmp)}, todoId: 'td-kill233', todoNumber: 233, timeoutMs: 30000 })`,
  ].join('\n'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('INFINITE_CODE_') && k !== 'NODE_TEST_CONTEXT'))
  const parent = spawn(process.execPath, [runner], { env, stdio: 'ignore' })
  let gatePgid = 0
  t.after(() => {
    try { parent.kill('SIGKILL') } catch {}
    if (gatePgid) { try { process.kill(-gatePgid, 'SIGKILL') } catch {} }
  })
  const parentExit = new Promise(r => parent.once('exit', r))
  assert.ok(await waitUntil(() => existsSync(marker), 10_000), 'gate child wrote marker')
  const [gateTmp, pgidStr] = readFileSync(marker, 'utf8').trim().split('|')
  gatePgid = Number(pgidStr)
  assert.match(basename(gateTmp), /^ic-k233-gate-[A-Za-z0-9]{6}$/)
  assert.ok(Number.isInteger(gatePgid) && gatePgid > 0)

  // Simulate abrupt kernel death (SIGKILL) before gate-runner's finish() can run.
  parent.kill('SIGKILL')
  await parentExit
  assert.ok(existsSync(gateTmp), 'gate temp dir remains after abrupt parent SIGKILL')
  assert.equal(processGroupAlive(gatePgid), true, 'detached gate process group is still running')
  const reg = readTempRegistry(tmp)
  assert.deepEqual(reg.map(e => [e.valid, e.entry.kind, basename(e.entry.path), e.entry.todoId, e.entry.holders[0].group]),
    [[true, 'test-temp', basename(gateTmp), 'td-kill233', true]])

  // While the gate process group is still running, neither card cleanup nor sweep may touch the dir.
  const cardBusy = await cleanupCardTemp({ roots: [tmp], todoId: 'td-kill233' })
  assert.deepEqual(cardBusy.skipped.map(s => [s.name, s.reason]), [[basename(gateTmp), 'active-pid']])
  const sweepBusy = await sweepTemp({ roots: [tmp], registeredMinAgeMs: 0 })
  assert.deepEqual(sweepBusy.skipped.map(s => [s.name, s.reason]), [[basename(gateTmp), 'active-pid']])
  assert.ok(existsSync(gateTmp))

  // Once the orphaned process group is killed, card cleanup immediately reclaims it.
  process.kill(-gatePgid, 'SIGKILL')
  assert.ok(await waitUntil(() => !processGroupAlive(gatePgid), 5000), 'gate process group exited')
  const cardClean = await cleanupCardTemp({ roots: [tmp], todoId: 'td-kill233' })
  assert.deepEqual(names(cardClean.removed), [basename(gateTmp)])
  assert.equal(existsSync(gateTmp), false)
  assert.deepEqual(readTempRegistry(tmp), [])
})

test('#233 orchestrator runTrackedTestGate passes card number and todoId to gate temp root', async t => {
  const root = mkRoot(t)
  const temp = dir(join(root, 'tmp'))
  const repo = dir(join(root, 'repo'))
  const dataDir = join(root, 'data')
  const wt = join(dataDir, 'worktrees', 'wt-card')
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.org')
  git(repo, 'commit', '--allow-empty', '-m', 'v1')
  git(repo, 'worktree', 'add', '-b', 'card/233', wt)
  const snapshotFile = join(root, 'gate-reg-snapshot.json')
  writeFileSync(join(wt, 'probe.mjs'), [
    "import { writeFileSync } from 'node:fs'",
    `import { readTempRegistry } from ${JSON.stringify(new URL('../src/shared/temp-registry.mjs', import.meta.url).href)}`,
    `writeFileSync(${JSON.stringify(snapshotFile)}, JSON.stringify({ tmpdir: process.env.TMPDIR, entries: readTempRegistry(${JSON.stringify(temp)}) }))`,
    "console.log('ok')",
  ].join('\n'))
  git(wt, 'add', 'probe.mjs')
  git(wt, 'commit', '-m', 'add probe')
  const sha = git(wt, 'rev-parse', 'HEAD')

  const savedTmp = process.env.TMPDIR
  process.env.TMPDIR = temp
  t.after(() => {
    if (savedTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = savedTmp
  })

  const core = hygieneCore(t, root, { tempRoots: [temp] })
  const { db, orchestrator: o } = core
  const project = db.createProject({ name: 'repo', repoPath: repo, testCommand: 'node probe.mjs' })
  const td = db.createTodo({ projectId: project.id, title: 'gate temp wiring', kind: 'code' })
  db.updateTodo(td.id, { phase: 'review', branchName: 'card/233', worktreePath: wt, reviewSha: sha, review: { verdict: 'APPROVED' } })

  const { todo } = await o.mergeBuild({ todoId: td.id })
  assert.equal(todo.phase, 'done')
  assert.equal(todo.testGate.exitCode, 0)
  const snap = JSON.parse(readFileSync(snapshotFile, 'utf8'))
  assert.match(basename(snap.tmpdir), new RegExp(`^ic-k${td.number}-gate-[A-Za-z0-9]{6}$`))
  assert.equal(snap.entries.length, 1)
  assert.deepEqual([snap.entries[0].valid, snap.entries[0].entry.kind, snap.entries[0].entry.todoId], [true, 'test-temp', td.id])
  assert.equal(existsSync(snap.tmpdir), false, 'gate temp dir cleaned up after orchestrator gate')
  assert.deepEqual(readTempRegistry(temp), [])
})

test('#233 run-with-temp helper: auto-detects card from worktree/flag, cleans on pass/fail/SIGTERM, --keep unregisters, SIGKILLed wrapper reclaimed by sweep', async t => {
  // Unit checks for arg parser & card inference.
  assert.deepEqual(parseRunWithTempArgs(['--card', '233', '--', 'npm', 'test']),
    { card: '233', todoId: '', role: 'test', keep: false, help: false, cmd: ['npm', 'test'], error: '' })
  assert.deepEqual(parseRunWithTempArgs(['node', '--test', 'a.mjs']),
    { card: '', todoId: '', role: 'test', keep: false, help: false, cmd: ['node', '--test', 'a.mjs'], error: '' })
  assert.match(parseRunWithTempArgs(['--bogus', 'npm', 'test']).error, /unknown option/)
  assert.deepEqual(resolveCardIdentity({ cwd: '/x/worktrees/proj-00000000-233-9999', env: {}, readBranch: () => '' }),
    { todoNumber: 233, todoId: '' })
  assert.deepEqual(resolveCardIdentity({ card: 'td-demo', cwd: '/x/plain', env: {}, readBranch: () => '' }),
    { todoNumber: null, todoId: 'td-demo' })
  assert.deepEqual(resolveCardIdentity({ cwd: '/x/plain', env: { INFINITE_CODE_TODO_NUMBER: '77', INFINITE_CODE_TODO_ID: 'td-77' }, readBranch: () => '' }),
    { todoNumber: 77, todoId: 'td-77' })

  const root = mkRoot(t)
  const tmp = dir(join(root, 'tmp'))
  const fakeWt = dir(join(root, 'proj-00000000-233-cafe'))
  const toolBin = fileURLToPath(new URL('../.agents/tools/run-with-temp', import.meta.url))
  const scriptBin = fileURLToPath(new URL('../scripts/run-with-temp.mjs', import.meta.url))
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('INFINITE_CODE_') && k !== 'NODE_TEST_CONTEXT'))
  const env = { ...cleanEnv, TMPDIR: tmp }

  // 1) Auto-detect card #233 from worktree dirname + pass (rc=0) via .agents/tools/run-with-temp.
  const pass = spawnSync(process.execPath, [toolBin, '--', process.execPath, '-e', 'console.log(process.env.TMPDIR)'], {
    cwd: fakeWt, env, encoding: 'utf8', timeout: 15_000,
  })
  assert.equal(pass.status, 0, pass.stderr)
  const passDir = pass.stdout.trim()
  assert.match(basename(passDir), /^ic-k233-test-[A-Za-z0-9]{6}$/)
  assert.equal(existsSync(passDir), false, 'cleaned on pass')
  assert.deepEqual(readTempRegistry(tmp), [])

  // 2) Fail (rc=7) with explicit --card 99: exit code preserved, temp cleaned.
  const fail = spawnSync(process.execPath, [scriptBin, '--card', '99', '--', process.execPath, '-e', 'console.log(process.env.TMPDIR);process.exit(7)'], {
    cwd: root, env, encoding: 'utf8', timeout: 15_000,
  })
  assert.equal(fail.status, 7, fail.stderr)
  const failDir = fail.stdout.trim()
  assert.match(basename(failDir), /^ic-k99-test-[A-Za-z0-9]{6}$/)
  assert.equal(existsSync(failDir), false, 'cleaned on failure')
  assert.deepEqual(readTempRegistry(tmp), [])

  // 3) --keep: keeps dir on disk, drops registry entry (per #150), notes path on stderr.
  const kept = spawnSync(process.execPath, [scriptBin, '--card', '233', '--keep', '--', process.execPath, '-e', 'console.log(process.env.TMPDIR)'], {
    cwd: root, env, encoding: 'utf8', timeout: 15_000,
  })
  assert.equal(kept.status, 0, kept.stderr)
  const keptDir = kept.stdout.trim()
  assert.match(basename(keptDir), /^ic-k233-test-[A-Za-z0-9]{6}$/)
  assert.ok(existsSync(keptDir), '--keep preserves dir')
  assert.deepEqual(readTempRegistry(tmp), [], '--keep drops registry entry')
  assert.match(kept.stderr, /kept temp dir/)
  rmSync(keptDir, { recursive: true, force: true })

  if (process.platform !== 'win32') {
    // 4) SIGTERM to wrapper: forwards to child process group, cleans temp dir & unregisters.
    const termMarker = join(root, 'term.txt')
    const termProc = spawn(process.execPath, [
      scriptBin, '--card', '233', '--',
      process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(`${termMarker}.tmp`)},process.env.TMPDIR);require('node:fs').renameSync(${JSON.stringify(`${termMarker}.tmp`)},${JSON.stringify(termMarker)});setTimeout(()=>{},30000)`,
    ], { cwd: root, env, stdio: 'ignore' })
    t.after(() => { try { termProc.kill('SIGKILL') } catch {} })
    const termExit = new Promise(r => termProc.once('exit', code => r(code)))
    assert.ok(await waitUntil(() => existsSync(termMarker), 10_000), 'SIGTERM child started')
    const termDir = readFileSync(termMarker, 'utf8')
    termProc.kill('SIGTERM')
    const code = await termExit
    assert.equal(code, 143)
    assert.match(basename(termDir), /^ic-k233-test-[A-Za-z0-9]{6}$/)
    assert.equal(existsSync(termDir), false, 'cleaned on SIGTERM')
    assert.deepEqual(readTempRegistry(tmp), [])

    // 5) SIGKILL to wrapper while child runs: child group holder keeps dir alive; once child killed, sweep reclaims it.
    const killMarker = join(root, 'kill.txt')
    const killProc = spawn(process.execPath, [
      scriptBin, '--card', '233', '--todo-id', 'td-rwt233', '--',
      '/bin/sh', '-c', `sleep 60 & echo "$TMPDIR|$$" > ${killMarker}.tmp && mv ${killMarker}.tmp ${killMarker} && wait`,
    ], { cwd: fakeWt, env, stdio: 'ignore' })
    let childPgid = 0
    t.after(() => {
      try { killProc.kill('SIGKILL') } catch {}
      if (childPgid) { try { process.kill(-childPgid, 'SIGKILL') } catch {} }
    })
    const killExit = new Promise(r => killProc.once('exit', r))
    assert.ok(await waitUntil(() => existsSync(killMarker), 10_000), 'SIGKILL child started')
    const [killDir, pidStr] = readFileSync(killMarker, 'utf8').trim().split('|')
    childPgid = Number(pidStr)
    assert.match(basename(killDir), /^ic-k233-test-[A-Za-z0-9]{6}$/)

    killProc.kill('SIGKILL')
    await killExit
    assert.ok(existsSync(killDir), 'dir stays while child process group runs')
    const reg = readTempRegistry(tmp)
    assert.equal(reg.length, 1)
    assert.equal(reg[0].valid, true)
    assert.equal(reg[0].entry.kind, 'script-temp')
    assert.equal(reg[0].entry.todoId, 'td-rwt233')
    assert.ok(reg[0].entry.holders.some(h => h.pid === childPgid && h.group === true), 'child process group registered as holder')
    const busySweep = await sweepTemp({ roots: [tmp], registeredMinAgeMs: 0 })
    assert.deepEqual(busySweep.skipped.map(s => [s.name, s.reason]), [[basename(killDir), 'active-pid']])

    process.kill(-childPgid, 'SIGKILL')
    assert.ok(await waitUntil(() => !processGroupAlive(childPgid), 5000), 'child process group exited')
    const cleanSweep = await sweepTemp({ roots: [tmp], registeredMinAgeMs: 0 })
    assert.deepEqual(names(cleanSweep.removed), [basename(killDir)])
    assert.equal(existsSync(killDir), false)
    assert.deepEqual(readTempRegistry(tmp), [])
  }
})

test('#233 wiring & doc guard: run-with-temp tool is executable and docs/skills forbid bare TMPDIR=$(mktemp -d)', () => {
  const toolPath = fileURLToPath(new URL('../.agents/tools/run-with-temp', import.meta.url))
  const toolSrc = readFileSync(toolPath, 'utf8')
  assert.match(toolSrc, /^#!\/usr\/bin\/env node\n\/\/ .+run-with-temp|TMPDIR=\$\(mktemp -d\)/)
  if (process.platform !== 'win32') {
    assert.ok((statSync(toolPath).mode & 0o111) !== 0, '.agents/tools/run-with-temp must be executable')
  }
  const hygieneDoc = readFileSync(new URL('../docs/hygiene.md', import.meta.url), 'utf8')
  const contribDoc = readFileSync(new URL('../CONTRIBUTING.md', import.meta.url), 'utf8')
  const skillDoc = readFileSync(new URL('../.agents/skills/hygiene-sweep/SKILL.md', import.meta.url), 'utf8')
  const topicSkill = readFileSync(new URL('../.agents/skills/verify-topic-executor/SKILL.md', import.meta.url), 'utf8')
  for (const [name, text] of [['docs/hygiene.md', hygieneDoc], ['CONTRIBUTING.md', contribDoc], ['hygiene-sweep SKILL', skillDoc]]) {
    assert.match(text, /run-with-temp/, `${name} documents run-with-temp`)
    assert.match(text, /ic-k<N>-gate-/, `${name} documents card-prefixed gate temp root`)
    assert.match(text, /(?:严禁|禁止).*TMPDIR=\$\(mktemp -d\)/, `${name} forbids bare TMPDIR=$(mktemp -d)`)
  }
  assert.doesNotMatch(contribDoc, /^S=\$\(mktemp -d\)/m, 'CONTRIBUTING.md no longer uses bare S=$(mktemp -d)')
  assert.doesNotMatch(topicSkill, /^root=\$\(mktemp -d\)/m, 'verify-topic-executor SKILL no longer uses bare root=$(mktemp -d)')
})
