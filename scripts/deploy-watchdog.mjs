#!/usr/bin/env node
// #361 Puts a prepared release live, watches it, and goes back to the previous one when it does not hold.
// scripts/deploy-release.mjs starts this detached, so it outlives the terminal, the agent session and the kernel it
// restarts:
//
//   node scripts/deploy-watchdog.mjs <releases>/reports/<name>.json
//
// The report file is both the plan (written by deploy-release) and, updated in place, the result.
//
// A release holds when GET /up answers with the commit of that release and the same process keeps answering for
// `stableMs`. main.mjs listens only after both databases passed their checks and migrations (#357), so an answer also
// means the migrations are done. Anything else within `windowMs` rolls the code back. Until a restart is through, the
// process being replaced may still answer, or crash once more and write to the log, so everything here goes by the
// commit, never by who came first.
//
// THE DATABASES ARE NEVER TOUCHED HERE. Restoring the backup would drop whatever was written since. The report says
// whether the new version left the databases unreadable for the old one, and gives the command a person can run.
//
// Exit code: 0 deployed, 1 nothing changed, 3 rolled back, 4 rollback refused or the previous release does not hold either.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  accessSync, closeSync, constants, fstatSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { get } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { BACKUP_DATABASES, backupDatabaseFile, readBackupManifest, syncDir } from '../src/core/backup.mjs'
import { readSqliteUserVersion } from '../src/core/backup-worker.mjs'
import { acquireDataDirLock, isProcessAlive } from '../src/lock.mjs'
import { COMMIT_SHA, RELEASE_META, readReleaseMeta } from '../src/release-meta.mjs'
import { safeRemove } from '../src/shared/safe-remove.mjs'
import { WEB_DIST_FILES } from './ensure-web-dist.mjs'

export const EXIT_CODES = Object.freeze({ deployed: 0, aborted: 1, rolled_back: 3, rollback_failed: 4 })
const POLL_MS = 500
const PROBE_TIMEOUT_MS = 2000
const LOG_TAIL_BYTES = 64 * 1024
const STAGING = /^(?:[0-9a-f]{40}|[0-9a-f]{64})\.staging-(\d+)-[0-9a-f]{6}(?:\.tar)?$/

// ---- releases directory --------------------------------------------------------------------------------------------

/** The commit `current` points to, or null when there is no such link yet. Anything but our own link is an error. */
export function readCurrent(releases) {
  const link = join(releases, 'current')
  let target
  try {
    target = readlinkSync(link)
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw new Error(`${link} 不是软链接，请先移走它`)
  }
  if (!COMMIT_SHA.test(target)) throw new Error(`${link} 指向 ${target}，不是本脚本建立的发布目录`)
  return target
}

// The supervisor starts main.mjs. The release build removes node_modules, so the bundle must already be usable.
const ROLLBACK_FILES = [RELEASE_META, 'main.mjs', ...WEB_DIST_FILES.map(name => `web/dist/${name}`)]

function rollbackProblem(releases, sha) {
  const dir = join(releases, sha)
  for (const name of ROLLBACK_FILES) {
    const path = join(dir, name)
    try {
      const stat = statSync(path)
      if (!stat.isFile() || !stat.size) return `${sha}/${name} 应为非空普通文件`
      accessSync(path, constants.R_OK)
    } catch (err) {
      return `${sha}/${name} 缺失或不可读（${err.code}）`
    }
  }
  const meta = readReleaseMeta(dir)
  if (!meta) return `${sha}/${RELEASE_META} 无效`
  if (meta.commitSha !== sha) return `${RELEASE_META} 的 SHA ${meta.commitSha} 与目录 ${sha} 不符`
  return null
}

export function assertRollbackReady(releases, sha) {
  const problem = rollbackProblem(releases, sha)
  if (problem) throw new Error(`回滚目标预检失败，未执行切换：${problem}`)
}

/** Atomic: at any moment `current` is either the old link or the new one. */
export function pointCurrent(releases, sha) {
  const temp = join(releases, `.current-${process.pid}`)
  rmSync(temp, { force: true })
  symlinkSync(sha, temp)
  renameSync(temp, join(releases, 'current'))
  syncDir(releases)
}

/** One deployment at a time per releases directory. */
export function lockReleases(releases) {
  try {
    return acquireDataDirLock(releases, { filename: '.deploy.lock' })
  } catch (err) {
    if (err?.code === 'KERNEL_DATADIR_LOCKED') throw new Error(`另一次部署正在进行（pid ${err.holderPid ?? '?'}）`)
    throw err
  }
}

/** Staging paths carry the pid that owns them, so what a killed deployment left behind can be told from a live one. */
export const stagingPath = (releases, sha) => join(releases, `${sha}.staging-${process.pid}-${randomBytes(3).toString('hex')}`)

/** Removes staging directories and archives whose deployment is gone. Returns what could not be removed. */
export async function removeOrphans(releases) {
  const errors = []
  for (const name of readdirSync(releases)) {
    const pid = STAGING.exec(name)?.[1]
    if (!pid || isProcessAlive(pid)) continue
    const r = await safeRemove(join(releases, name), { root: releases })
    if (!r.removed) errors.push(`${name}: ${r.error || r.reason}`)
  }
  return errors
}

/** Keeps `spare` and the newest others up to `keep` releases, removes the rest and orphaned staging directories. */
export async function pruneReleases({ releases, keep, spare }) {
  const names = readdirSync(releases)
  const builtAt = name => Date.parse(readReleaseMeta(join(releases, name))?.builtAt) || 0
  const byAge = names.filter(name => COMMIT_SHA.test(name)).sort((a, b) => builtAt(b) - builtAt(a))
  const kept = new Set(spare)
  for (const name of byAge) if (kept.size < keep) kept.add(name)
  const doomed = []
  const removed = []
  const errors = []
  for (const name of byAge.filter(name => !kept.has(name))) {
    // Renamed first: a removal cut short must not leave half a release under a name that counts as a complete one.
    const staging = stagingPath(releases, name)
    try {
      renameSync(join(releases, name), staging)
      doomed.push(staging.slice(releases.length + 1))
      removed.push(name)
    } catch (err) { errors.push(`${name}: ${err.message}`) }
  }
  for (const name of doomed) {
    const r = await safeRemove(join(releases, name), { root: releases })
    if (!r.removed) errors.push(`${name}: ${r.error || r.reason}`)
  }
  errors.push(...await removeOrphans(releases))
  return { kept: byAge.filter(name => kept.has(name)), removed, errors }
}

export function writeReport(file, report) {
  writeFileSync(`${file}.partial`, JSON.stringify(report, null, 2) + '\n')
  renameSync(`${file}.partial`, file)
}

// ---- observation ---------------------------------------------------------------------------------------------------

/** What GET /up says: { pid, sha, startedAt }, or { error } for anything that is not a proper answer. */
export function probe(port) {
  return new Promise(done => {
    const req = get({ host: '127.0.0.1', port, path: '/up', agent: false, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('error', err => done({ error: err.message }))
      res.on('end', () => {
        try {
          const { ok, pid, sha, startedAt } = JSON.parse(body)
          if (res.statusCode === 200 && ok === true && pid > 0) return done({ pid, sha, startedAt })
        } catch {}
        done({ error: `HTTP ${res.statusCode}，不是 /up 的应答` })
      })
    })
    req.on('error', err => done({ error: err.name === 'TimeoutError' ? '应答超时' : err.code || err.message }))
  })
}

const sizeOf = path => (path && statSync(path, { throwIfNoEntry: false })?.size) || 0

/** The last database failure report (#357) that release `sha` wrote to the stderr log after `offset`, or null. */
export function databaseFailureSince(errLog, offset, sha) {
  if (!errLog) return null
  let text
  try {
    const fd = openSync(errLog, 'r')
    try {
      const { size } = fstatSync(fd)
      const from = Math.max(size < offset ? 0 : offset, size - LOG_TAIL_BYTES) // smaller than before: the log was rotated
      const buffer = Buffer.alloc(size - from)
      text = buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, from))
    } finally { closeSync(fd) }
  } catch { return null }
  for (const line of text.split('\n').reverse()) {
    try {
      const report = JSON.parse(line)
      if (report?.ok === false && /^DB_/.test(report.code) && report.sha === sha) return report
    } catch {}
  }
  return null
}

/** Waits for release `sha` to hold (see the top). Resolves to { up } or { failure }. */
export async function observe({ port, sha, errLog, logOffset, windowMs, stableMs, pollMs = POLL_MS }) {
  const deadline = performance.now() + windowMs
  const fail = (reason, detail, more) => ({ failure: { reason, detail, ...more } })
  let pid = 0
  let answers = 0 // in a row; counted, not timed, so that a computer that slept in between proves nothing
  for (;;) {
    const up = await probe(port)
    if (up.pid && up.sha === sha) {
      if (pid && up.pid !== pid) return fail('pid_changed', `进程 ${pid} 已退出并被重新拉起为 ${up.pid}`)
      pid = up.pid
      answers += 1
      if ((answers - 1) * pollMs >= stableMs) return { up }
    } else {
      answers = 0
      const database = databaseFailureSince(errLog, logOffset, sha)
      // Another process may let go of a locked database in time, the other failures do not go away by themselves.
      if (database && database.category !== 'locked') return fail('database', `${database.code}：${database.message}`, { database })
      if (pid && !isProcessAlive(pid)) return fail('exited', `进程 ${pid} 应答后又退出`)
      if (performance.now() >= deadline) {
        const seconds = Math.round(windowMs / 1000)
        if (up.pid) return fail('sha_mismatch', `${seconds} 秒后应答的仍是提交 ${up.sha ?? '未知'}（pid ${up.pid}），应为 ${sha}`)
        return fail('not_ready', `${seconds} 秒内没有稳定应答，最后一次：${up.error}`, database ? { database } : {})
      }
    }
    await sleep(pollMs)
  }
}

// ---- databases after a rollback ------------------------------------------------------------------------------------

export const quote = value => `'${String(value).replaceAll("'", `'\\''`)}'`

function userVersion(path) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 5000') // a kernel that keeps restarting holds it for moments
    return db.prepare('PRAGMA user_version').get().user_version >>> 0
  } finally { db.close() }
}

function backupUserVersion(groupDir, name) {
  try {
    const manifest = readBackupManifest(groupDir)
    const entry = manifest.databases.find(d => d.name === name)
    if (entry) {
      return readSqliteUserVersion(join(groupDir, backupDatabaseFile(entry)), { compression: entry.compression })
    }
  } catch {}
  return userVersion(join(groupDir, name))
}

/**
 * A migration that older versions cannot live with has to raise PRAGMA user_version (#357: they then refuse to open the
 * file, DB_SCHEMA_NEWER). That is the one sign that the backup is needed. Without it the old version runs on the
 * databases as they are, with everything written since.
 */
export function databaseAdvice({ dataDir, backup, port, service }) {
  const script = fileURLToPath(new URL('./restore-backup.mjs', import.meta.url))
  const restore = `node ${quote(script)} --group ${quote(backup)} --in-place --confirm-restore --db-dir ${quote(dataDir)} --port ${port}`
  const advice = {
    restored: false,
    backup,
    restoreCommand: service
      ? `launchctl bootout ${quote(service.target)}; ${restore} && launchctl bootstrap ${quote(dirname(service.target))} ${quote(service.plist)}`
      : restore,
  }
  try {
    const raised = BACKUP_DATABASES.filter(name => userVersion(join(dataDir, name)) > backupUserVersion(backup, name))
    if (raised.length) {
      return {
        ...advice, restoreRequired: true,
        note: `新版对 ${raised.join('、')} 做了不可逆迁移，旧版不能使用。数据库没有自动恢复，确认可以丢弃部署后的写入后，请人工执行 restoreCommand`,
      }
    }
    return { ...advice, restoreRequired: false, note: '没有不可逆迁移，数据库保持原样，部署后的写入都在。旧版数据异常时才需要人工执行 restoreCommand，会丢掉部署后的写入' }
  } catch (err) {
    return { ...advice, restoreRequired: null, note: `无法读取数据库版本（${err.message}），没有改动数据库，请人工检查后决定是否执行 restoreCommand` }
  }
}

// ---- deployment ----------------------------------------------------------------------------------------------------

/** Runs the plan in `file` to its end and returns the final report. */
export async function runDeployment(file) {
  const report = JSON.parse(readFileSync(file, 'utf8'))
  const { releases, from, to, port, errLog, restart, windowMs, stableMs } = report
  const save = patch => {
    Object.assign(report, patch)
    try { writeReport(file, report) } catch {} // a full disk must not stop a rollback
    return report
  }
  const finish = (status, patch) => save({ status, ok: status === 'deployed', finishedAt: new Date().toISOString(), ...patch })

  // Never throws: whatever goes wrong once `current` may have moved has to end in a rollback.
  async function goLive(sha, { evenIfRestartFails = false } = {}) {
    try {
      const logOffset = sizeOf(errLog)
      pointCurrent(releases, sha)
      const r = spawnSync(restart[0], restart.slice(1), { encoding: 'utf8', timeout: windowMs, killSignal: 'SIGKILL' })
      if (r.status !== 0 && !evenIfRestartFails) {
        return { failure: { reason: 'restart_failed', detail: `${restart.join(' ')}：${r.error?.message || r.stderr.trim() || `退出码 ${r.status}`}` } }
      }
      if (!evenIfRestartFails) save({ restartedAt: new Date().toISOString() })
      const seen = await observe({ port, sha, errLog, logOffset, windowMs, stableMs })
      // Where the log says why: what this version wrote, without what the previous one adds after the rollback.
      if (seen.failure && errLog) seen.failure.errLogRange = [logOffset, sizeOf(errLog)]
      return seen
    } catch (err) {
      return { failure: { reason: 'error', detail: String(err?.message || err) } }
    }
  }

  let lock
  try {
    lock = lockReleases(releases)
    save({ status: 'waiting', watchdogPid: process.pid })
    await sleep(report.delayMs)
    if (readCurrent(releases) !== from) throw new Error('current 在等待期间被改动')
    assertRollbackReady(releases, from)
  } catch (err) {
    lock?.release()
    return finish('aborted', { failure: { reason: 'not_started', detail: String(err?.message || err) } })
  }
  try {
    save({ status: 'observing', switchedAt: new Date().toISOString() })
    const { up, failure } = await goLive(to)
    if (up) {
      const cleanup = await pruneReleases({ releases, keep: report.keep, spare: [to, from] }).catch(err => ({ errors: [err.message] }))
      return finish('deployed', { running: up, cleanup })
    }
    save({ status: 'rolling_back', failure })
    // A failed restart can leave the old process answering even after its entry has disappeared.
    const problem = rollbackProblem(releases, from)
    const back = problem
      ? { failure: { reason: 'not_started', detail: `回滚目标预检失败，未切回上一版本，未再次重启：${problem}` } }
      : await goLive(from, { evenIfRestartFails: true })
    return finish(back.up ? 'rolled_back' : 'rollback_failed', {
      running: back.up ?? null, ...(back.failure && { rollbackFailure: back.failure }), database: databaseAdvice(report),
    })
  } finally {
    lock.release()
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2]
  if (!file || process.argv.length !== 3) {
    console.error('用法：node scripts/deploy-watchdog.mjs <部署报告.json>（由 scripts/deploy-release.mjs 启动）')
    process.exit(2)
  }
  const report = await runDeployment(resolve(file))
  console.log(JSON.stringify(report))
  process.exitCode = EXIT_CODES[report.status]
}
