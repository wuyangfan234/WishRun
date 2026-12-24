// @tier integration @area ops
// #363 The backup sweep (src/core/hygiene.mjs pruneBackups) and symbolic links: a backups/ that is itself a link, links
// inside a real backups/, and a snapshot directory swapped for a link while the sweep runs. Nothing outside is removed.
// Synthetic files in a registered temp dir only; the live data dir is never involved.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  lstatSync, lutimesSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { createHygieneService, HYGIENE_LAST_KV, pruneBackups } from '../src/core/hygiene.mjs'
import { cleanKernelEnv } from './helpers/spawn-env.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2025, 0, 1)
const TEMP = '.tmp-daily-20261201T000000000Z-abcdef'
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const posix = { skip: process.platform === 'win32' && 'POSIX symlinks' }
const names = list => list.map(x => x.name).sort()
const reasons = res => res.skipped.map(s => [s.name, s.reason])

function aged(path, days) {
  const at = (NOW - days * DAY) / 1000
  lutimesSync(path, at, at)
  return path
}
function sqlite(path, days) {
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE t (x)')
  db.close()
  return aged(path, days)
}
/** A directory with one of each thing the sweep removes (EXPIRED) and the newest snapshot, which it keeps. */
const EXPIRED = ['old.sqlite', 'other.sqlite-shm', 'other.sqlite-wal', 'pre-old', 'trim-1.jsonl']
const KEPT = ['newest.sqlite', 'trim-2.jsonl']
function fill(dir) {
  mkdirSync(join(dir, 'pre-old'), { recursive: true })
  sqlite(join(dir, 'pre-old', 'kernel.sqlite'), 90)
  aged(join(dir, 'pre-old'), 90)
  sqlite(join(dir, 'old.sqlite'), 80)
  sqlite(join(dir, 'newest.sqlite'), 70)
  for (const n of [1, 2]) {
    const file = join(dir, `trim-${n}.jsonl`)
    writeFileSync(file, '{}\n')
    aged(file, 90 - n)
  }
  for (const suffix of ['-wal', '-shm']) {
    writeFileSync(join(dir, `other.sqlite${suffix}`), 'left over')
    aged(join(dir, `other.sqlite${suffix}`), 90)
  }
  return dir
}
/** Every entry below `dir`: its path, mtime and content. */
function snapshot(dir) {
  return readdirSync(dir, { recursive: true }).sort().map(name => {
    const st = lstatSync(join(dir, name))
    return [name, st.mtimeMs, st.isFile() ? readFileSync(join(dir, name)).toString('base64') : '']
  })
}

// Run the change at a filesystem operation boundary, with no timing assumptions. Each file runs in its own process.
function intercept(defer, method, wrap) {
  const original = fsp[method]
  defer(() => { fsp[method] = original; syncBuiltinESMExports() })
  fsp[method] = wrap(original)
  syncBuiltinESMExports()
}

test('#363 a backups/ that is a link is reported and left alone, target and link alike; a real one next to it is still swept', posix, async t => {
  const { root, defer } = tempDir(t, 'ic-k363-')
  const outside = fill(join(root, 'outside'))
  const before = snapshot(outside)
  const dataDir = join(root, 'home', 'data')
  const own = fill(join(dataDir, 'backups'))
  const ownBefore = snapshot(own)
  const linked = join(root, 'home', 'backups')
  symlinkSync(outside, linked)
  const db = openCoreDb({ dataDir })
  defer(() => db.close())
  const service = createHygieneService({ db, dataDir, backupDirs: [linked], log: quiet, externalPaths: [] })
  service.saveConfig({ backupKeep: 1, backupRetentionDays: 1 })

  for (const [dryRun, expected] of [[true, EXPIRED], [false, EXPIRED], [false, []]]) {
    const rep = await service.sweep({ dryRun, now: NOW })
    const { backups } = rep
    assert.deepEqual(snapshot(outside), before)
    assert.equal(readlinkSync(linked), outside)
    if (dryRun) assert.deepEqual(snapshot(own), ownBefore)
    assert.deepEqual(backups.dirs, [own])
    assert.deepEqual(names(backups.wouldRemove), dryRun ? expected : [])
    assert.deepEqual(names(backups.removed), dryRun ? [] : expected)
    assert.ok([...backups.wouldRemove, ...backups.removed].every(r => r.dir === own))
    assert.deepEqual(backups.skipped, [{ dir: join(root, 'home'), name: 'backups', kind: 'backup-dir', reason: 'symlink' }])
    assert.deepEqual([rep.totals.skipped, rep.totals.errors], [1, 0])
    assert.deepEqual(db.getKv(HYGIENE_LAST_KV, null).backups.skippedReasons, { symlink: 1 })
  }
  assert.deepEqual(readdirSync(own).sort(), KEPT)
})

test('#363 however the linked backups/ is written: trailing slash, a chain of links, a link to a swept dir, a dead link; a file is no backup dir', posix, async t => {
  const { root } = tempDir(t, 'ic-k363-')
  const outside = fill(join(root, 'outside'))
  const before = snapshot(outside)
  const own = fill(join(root, 'own'))
  const link = (name, target) => { symlinkSync(target, join(root, name)); return join(root, name) }
  const direct = link('direct', outside)
  writeFileSync(join(root, 'file'), 'x')
  const dirs = [direct + sep, link('chain', direct), link('to-own', own), link('dead', join(root, 'nowhere')), join(root, 'file'), join(root, 'missing'), own]
  for (const dryRun of [true, false]) {
    const res = await pruneBackups({ dirs, keep: 1, retentionDays: 1, dryRun, now: NOW })
    assert.deepEqual(names(dryRun ? res.wouldRemove : res.removed), EXPIRED, 'own is swept, once')
    assert.deepEqual(reasons(res), [['direct', 'symlink'], ['chain', 'symlink'], ['to-own', 'symlink'], ['dead', 'symlink'], ['file', 'not-directory']])
    assert.deepEqual(snapshot(outside), before)
  }
})

test('#363 a real backups/ reached through a linked parent is still the kernel\'s own and is swept', posix, async t => {
  const { root } = tempDir(t, 'ic-k363-')
  const own = fill(join(root, 'volume', 'backups'))
  symlinkSync(join(root, 'volume'), join(root, 'home'))
  const res = await pruneBackups({ dirs: [join(root, 'home', 'backups'), own], keep: 1, retentionDays: 1, now: NOW })
  assert.deepEqual([res.dirs, names(res.removed), res.skipped], [[own], EXPIRED, []])
})

test('#363 links inside a real backups/ (snapshot directory, snapshot, companion) are listed as unknown and not followed', posix, async t => {
  const { root } = tempDir(t, 'ic-k363-')
  const outside = fill(join(root, 'outside'))
  const before = snapshot(outside)
  const own = fill(join(root, 'backups'))
  const links = { 'pre-linked': 'pre-old', 'linked.sqlite': 'old.sqlite', 'gone.sqlite-wal': 'other.sqlite-wal' }
  for (const [name, target] of Object.entries(links)) {
    symlinkSync(join(outside, target), join(own, name))
    aged(join(own, name), 90)
  }
  for (const dryRun of [true, false]) {
    const res = await pruneBackups({ dirs: [own], keep: 1, retentionDays: 1, dryRun, now: NOW })
    assert.deepEqual(names(dryRun ? res.wouldRemove : res.removed), EXPIRED)
    assert.deepEqual(names(res.unknown), Object.keys(links).sort())
    assert.deepEqual(reasons(res).sort(), Object.keys(links).sort().map(name => [name, 'symlink']))
    assert.deepEqual(snapshot(outside), before)
    for (const [name, target] of Object.entries(links)) assert.equal(readlinkSync(join(own, name)), join(outside, target))
  }
  assert.deepEqual(readdirSync(own).sort(), [...Object.keys(links), ...KEPT].sort())
})

test('#363 a root replaced between lstat and realpath cannot redefine the backup root', posix, async t => {
  const { root, defer } = tempDir(t, 'ic-k363-')
  const own = fill(join(root, 'backups'))
  const outside = fill(join(root, 'outside'))
  const before = snapshot(outside)
  let swapped = false
  intercept(defer, 'lstat', lstat => async path => {
    const st = await lstat(path)
    if (path === own && !swapped) {
      renameSync(own, join(root, 'aside'))
      symlinkSync(outside, own)
      swapped = true
    }
    return st
  })
  const res = await pruneBackups({ dirs: [own], keep: 1, now: NOW })
  assert.ok(swapped)
  assert.deepEqual(snapshot(outside), before)
  assert.deepEqual([res.dirs, res.removed, reasons(res)], [[], [], [['backups', 'outside-root']]])
})

test('#363 an unresolved snapshot directory is skipped without entering it', posix, async t => {
  const { root, defer } = tempDir(t, 'ic-k363-')
  const own = fill(join(root, 'backups'))
  const read = []
  intercept(defer, 'realpath', realpath => async path => {
    if (path === join(own, 'pre-old')) throw Object.assign(new Error('unavailable'), { code: 'EIO' })
    return realpath(path)
  })
  intercept(defer, 'readdir', readdir => (path, opts) => { read.push(path); return readdir(path, opts) })
  const res = await pruneBackups({ dirs: [own], keep: 1, now: NOW })
  assert.deepEqual(reasons(res), [['pre-old', 'realpath-failed']])
  assert.ok(!read.includes(join(own, 'pre-old')))
  assert.deepEqual(names(res.removed), EXPIRED.filter(n => n !== 'pre-old'))
})

for (const what of ['a snapshot directory', 'backups/ itself', 'an already listed snapshot']) {
  test(`#363 ${what} swapped for a link: nothing read or removed behind the link`, posix, async t => {
    const { root, defer } = tempDir(t, 'ic-k363-')
    const outside = fill(join(root, 'outside'))
    // An interrupted backup of somebody else's, which the sweep would clear in a dir of its own.
    mkdirSync(join(outside, 'db-sets', TEMP), { recursive: true })
    const before = snapshot(outside)
    const own = join(root, 'backups')
    const whole = what === 'backups/ itself'
    const nested = what === 'an already listed snapshot'
    const [victim, target] = whole ? [own, outside] : [join(own, 'pre-old'), join(outside, 'pre-old')]
    let read, opened
    intercept(defer, 'open', open => (path, ...args) => { opened.push(path); return open(path, ...args) })
    intercept(defer, 'readdir', readdir => async (path, ...rest) => {
      const entries = await readdir(path, ...rest)
      read.push(path)
      if (path === (nested ? victim : own)) {
        renameSync(victim, join(root, 'aside'))
        symlinkSync(target, victim)
      }
      return entries
    })
    for (const dryRun of [true, false]) {
      for (const dir of [own, join(root, 'aside')]) rmSync(dir, { recursive: true, force: true })
      fill(own)
      mkdirSync(join(own, 'db-sets'))
      read = []
      opened = []
      const res = await pruneBackups({ dirs: [own], keep: 1, retentionDays: 1, dryRun, now: NOW })
      assert.ok(lstatSync(victim).isSymbolicLink(), 'swapped while the sweep ran')
      assert.deepEqual(read, nested ? [own, victim] : [own])
      assert.ok(!opened.some(p => p.startsWith(victim + sep)), 'no SQLite header read through the link')
      assert.ok(res.skipped.some(s => s.reason === 'outside-root'))
      if (whole) assert.ok(res.skipped.some(s => s.name === 'db-sets' && s.reason === 'outside-root'))
      assert.deepEqual(names(dryRun ? res.wouldRemove : res.removed), whole ? [] : EXPIRED.filter(n => n !== 'pre-old'))
      assert.deepEqual(snapshot(outside), before)
    }
  })
}

test('#363 the deletion check uses the original root even if it changes during the size walk', posix, async t => {
  const { root, defer } = tempDir(t, 'ic-k363-')
  const own = fill(join(root, 'backups'))
  const outside = fill(join(root, 'outside'))
  const before = snapshot(outside)
  intercept(defer, 'readdir', readdir => async (path, opts) => {
    const entries = await readdir(path, opts)
    if (path === join(own, 'pre-old') && !opts?.withFileTypes) {
      renameSync(own, join(root, 'aside'))
      symlinkSync(outside, own)
    }
    return entries
  })
  const res = await pruneBackups({ dirs: [own], keep: 1, now: NOW })
  assert.equal(readlinkSync(own), outside)
  assert.deepEqual(snapshot(outside), before)
  assert.ok(res.skipped.some(s => s.name === 'pre-old' && s.reason === 'outside-root'))
})

test('#363 a linked backup lock is never read or reclaimed as stale during temp cleanup', posix, async t => {
  const { root } = tempDir(t, 'ic-k363-')
  const own = join(root, 'backups')
  const outside = join(root, 'outside')
  writeFileSync(outside, 'not a lock')
  const dirs = [own, join(own, 'db-sets')]
  for (const dir of dirs) {
    mkdirSync(join(dir, TEMP), { recursive: true })
    symlinkSync(outside, join(dir, '.backup.lock'))
  }
  for (const dryRun of [true, false]) {
    const res = await pruneBackups({ dirs: [own], dryRun, now: NOW })
    assert.deepEqual([res.wouldRemove, res.removed], [[], []])
    assert.deepEqual(reasons(res), dirs.map(() => ['.backup.lock', 'symlink']))
    for (const dir of dirs) {
      assert.equal(readlinkSync(join(dir, '.backup.lock')), outside)
      assert.ok(lstatSync(join(dir, TEMP)).isDirectory())
    }
    assert.equal(readFileSync(outside, 'utf8'), 'not a lock')
  }
})

test('#363 hygiene-report says why a linked backups/ was skipped', posix, t => {
  const { root } = tempDir(t, 'ic-k363-')
  const outside = fill(join(root, 'outside'))
  const before = snapshot(outside)
  for (const dir of ['home', 'tmp']) mkdirSync(join(root, dir))
  symlinkSync(outside, join(root, 'home', 'backups'))
  const run = (...args) => {
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/hygiene-report.mjs', import.meta.url)), `--temp-roots=${join(root, 'tmp')}`, ...args], {
      encoding: 'utf8', timeout: 60_000, env: { ...cleanKernelEnv(), INFINITE_CODE_HOME: join(root, 'home') },
    })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout
  }
  const { backups } = JSON.parse(run('--json'))
  assert.deepEqual([backups.wouldRemove.count, backups.kept, backups.skipped], [0, 0, { symlink: 1 }])
  assert.match(run(), /^backups: .*skipped \{"symlink":1\}$/m)
  assert.deepEqual(snapshot(outside), before)
})
