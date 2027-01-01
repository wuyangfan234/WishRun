#!/usr/bin/env node
// #361 Deploys one commit as a release of its own, so the resident kernel never runs the working tree of the repo:
//
//   <releases>/<commit>/          the commit (git archive, without evidence/), its built web/dist and .release-meta.json
//   <releases>/current -> <commit>   what the LaunchAgent starts (docs/launchd/ai.infinite-code.kernel.plist)
//   <releases>/reports/*.json     one report per deployment
//
//   node scripts/deploy-release.mjs <commit> --init     build and back up, create `current`, restart nothing (first time)
//   node scripts/deploy-release.mjs <commit>            build, back up, then hand over to scripts/deploy-watchdog.mjs, which
//                                                       switches, restarts, watches GET /up and rolls back on failure
//   node scripts/deploy-release.mjs --tag vX.Y.Z        the same for a public release, downloaded instead of taken from a
//                                                       repo (#377, src/core/release-source.mjs)
//
// The kernel's own update (src/core/self-update.mjs) runs this script twice: --tag --build-only, then, once no task is
// running, the commit that was built. A release that is already built needs neither a repo nor the network.
//
// Everything up to the hand-over leaves the running kernel alone: a failed build or backup ends the deployment there.
// Exit code: 0 handed over (with --wait: deployed), 1 refused or failed and nothing changed, 2 usage,
// with --wait also 3 rolled back, 4 rollback refused or the previous release does not hold either.
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { constants, cpSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync, writeSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { DEFAULT_DATA_DIR, DEFAULT_PORT, KERNEL_HOME, isInsideStudioPlugins } from '../src/config.mjs'
import { createBackup } from '../src/core/backup.mjs'
import { RELEASE_TAG, downloadArchive, gitTreeId, resolveRelease } from '../src/core/release-source.mjs'
import { COMMIT_SHA, RELEASE_META, readReleaseMeta } from '../src/release-meta.mjs'
import { EXIT_CODES, assertRollbackReady, lockReleases, pointCurrent, readCurrent, stagingPath, writeReport } from './deploy-watchdog.mjs'
import { WEB_DIST_FILES, checkWebDistFreshness } from './ensure-web-dist.mjs'
import { DEFAULT_SERVICE_LABEL, buildSafeEnv } from './kernel-restart-delayed.mjs'

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url))
const WATCHDOG = fileURLToPath(new URL('./deploy-watchdog.mjs', import.meta.url))
const HANDOVER_TIMEOUT_MS = 15_000
const PROGRESS_INTERVAL_MS = 250

export const USAGE = `用法：node scripts/deploy-release.mjs <提交或引用> [选项]
      node scripts/deploy-release.mjs --tag <vX.Y.Z> [选项]

  --tag <vX.Y.Z>          部署公开仓的正式版：下载标签的源码归档，核对内容，再安装前端依赖并构建
  --build-only            只准备好发布目录，不备份、不切换、不重启
  --init                  首次启用：构建、备份并建立 current，不重启任何进程
  --wait                  等观察结束再返回。在任务卡或内核会话里不要用，重启会中断它
  --delay <秒>            交给观察进程后等多久再切换，默认 0
  --window <秒>           新进程必须在多久内开始稳定应答，默认 120
  --stable <秒>           同一进程要连续应答多久，默认 5
  --keep <个>             保留几个发布目录，至少 2，默认 3
  --repo <目录>           从哪个仓库取提交，默认本脚本所在仓库
  --releases <目录>       发布根目录，默认 $INFINITE_CODE_HOME/releases
  --data-dir <目录>       数据目录，默认 $INFINITE_CODE_DATA_DIR 或 $INFINITE_CODE_HOME/data
  --port <端口>           内核 HTTP 端口，默认 $INFINITE_CODE_PORT 或 ${DEFAULT_PORT}
  --label <名称>          LaunchAgent 名称，默认 ${DEFAULT_SERVICE_LABEL}
  --restart-command <命令> 不用 launchd 时的重启命令，由 /bin/sh 在最小环境变量下执行
  --err-log <文件>        内核标准错误日志，只与 --restart-command 一起用
  --json                  输出 JSON
  --progress              与 --json 一起用：每进入一步先输出一行 JSON`

// ---- building a release --------------------------------------------------------------------------------------------

function run(command, args, options) {
  const r = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options })
  if (r.status === 0) return r.stdout.trim()
  const output = r.error?.message || `${r.stdout}\n${r.stderr}`.trim().split('\n').slice(-20).join('\n')
  throw new Error(`${command} ${args.join(' ')} 失败（${r.signal || r.status}）：${output}`)
}

// The build must not use other versions than the commit asks for: the lockfile of the commit against what is installed.
function assertInstalled(lockfile, modules) {
  const { packages: wanted } = JSON.parse(readFileSync(lockfile, 'utf8'))
  let installed = {}
  try { installed = JSON.parse(readFileSync(join(modules, '.package-lock.json'), 'utf8')).packages } catch {}
  const off = Object.entries(wanted).filter(([path, p]) => path && installed[path]?.version !== p.version && !(p.optional && !installed[path]))
  if (off.length) throw new Error(`${modules} 与目标提交的 package-lock.json 不一致（${off.slice(0, 3).map(([path]) => path).join('、')}），请先在仓库执行 npm ci --prefix frontend`)
}

/** Unpacks the commit from the repo and copies the packages that are installed there. */
function fillFromRepo({ repo, sha, staging, archive, modules }) {
  // evidence/ is hundreds of megabytes of screenshots that nothing reads at run time.
  run('git', ['-C', repo, 'archive', '--format=tar', '--output', archive, sha, '--', '.', ':(exclude)evidence'])
  // -m (--touch): use extraction time instead of the commit timestamp, which may lie ahead of the local clock.
  run('tar', ['-xmf', archive, '-C', staging])
  // A real copy, also when the repo is a worktree whose node_modules is a link: npm must never reach the repo's own.
  const installed = realpathSync(join(repo, 'frontend', 'node_modules'))
  assertInstalled(join(staging, 'frontend', 'package-lock.json'), installed)
  rmSync(modules, { recursive: true, force: true })
  cpSync(installed, modules, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
}

/** Downloads a public release, checks that it is the commit, and installs its packages by its lockfile. */
async function fillFromPublic({ source, staging, archive, step }) {
  let reported = -Infinity
  const startedAt = performance.now()
  const { bytes, sha256 } = await downloadArchive(source.url, archive, {
    onProgress(progress) {
      const at = performance.now()
      if (progress.received && progress.received !== progress.total && at - reported < PROGRESS_INTERVAL_MS) return
      reported = at
      step('download', { ...progress, elapsedMs: Math.round(at - startedAt) })
    },
  })
  step('verify', { received: bytes })
  run('tar', ['-xmf', archive, '-C', staging, '--strip-components=1'])
  const tree = gitTreeId(staging)
  if (tree !== source.tree) throw new Error(`下载内容与标签 ${source.tag} 的提交不一致，已丢弃（目录树应为 ${source.tree}，实为 ${tree}）`)
  const { version } = JSON.parse(readFileSync(join(staging, 'package.json'), 'utf8'))
  if (`v${version}` !== source.tag) throw new Error(`标签 ${source.tag} 里的 package.json 写的是 ${version}，已拒绝`)
  step('dependencies')
  // The lockfile pins the hash of every package. None of them needs its install script for a build.
  run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: join(staging, 'frontend') })
  return { ...source, archiveSha256: sha256, officialSha256: null }
}

/**
 * Builds `<releases>/<sha>` from the commit alone; uncommitted files of the repo never get in. It gets its final name
 * once complete, so an existing release is reused as it is. A failure leaves nothing behind.
 */
export async function prepareRelease({ repo, sha, releases, source, step = () => {} }) {
  const dir = join(releases, sha)
  if (readReleaseMeta(dir)?.commitSha === sha) return { dir, reused: true }
  const staging = stagingPath(releases, sha)
  const archive = `${staging}.tar`
  try {
    mkdirSync(staging)
    const modules = join(staging, 'frontend', 'node_modules')
    const origin = source ? await fillFromPublic({ source, staging, archive, step }) : fillFromRepo({ repo, sha, staging, archive, modules })
    if (!lstatSync(modules).isDirectory()) throw new Error(`${modules} 不是真实目录`)
    step('build')
    run('npm', ['run', 'build:web'], { cwd: staging })
    let web = checkWebDistFreshness({ repoRoot: staging })
    // The staging tree started empty and web/dist was just built from its sources. If the wall clock stepped back
    // between unpacking and building, align the new artifacts to the newest source mtime so the deployed release
    // (which removes frontend/node_modules below) stays fresh when main.mjs checks it on boot.
    if (web.status === 'stale' && web.newestSource) {
      const stamp = new Date(Math.ceil(web.newestSource.mtimeMs))
      for (const name of WEB_DIST_FILES) utimesSync(join(web.distDir, name), stamp, stamp)
      web = checkWebDistFreshness({ repoRoot: staging })
    }
    if (!web.fresh) throw new Error(`前端构建后 web/dist 仍不可用：${web.missing.join('、') || web.newerSources.slice(0, 3).join('、')}`)
    rmSync(modules, { recursive: true, force: true }) // only the build needs it
    writeFileSync(join(staging, RELEASE_META), JSON.stringify({ commitSha: sha, builtAt: new Date().toISOString(), node: process.versions.node, ...(origin && { source: origin }) }, null, 2) + '\n')
    renameSync(staging, dir)
    return { dir, reused: false }
  } finally {
    for (const path of [staging, archive]) rmSync(path, { recursive: true, force: true })
  }
}

// ---- the service ---------------------------------------------------------------------------------------------------

/** What launchd has loaded, read only. Refuses a service that does not start `<releases>/current`. */
export function launchdService({ label, releases, run: launchctl = run, uid = process.getuid() }) {
  const target = `gui/${uid}/${label}`
  const loaded = launchctl('/bin/launchctl', ['print', target])
  const value = key => new RegExp(`^\\t${key} = (.+)$`, 'm').exec(loaded)?.[1] ?? ''
  const entry = join(releases, 'current', 'main.mjs')
  if (!loaded.split('\n').some(line => line.trim() === entry)) {
    throw new Error(`${target} 启动的不是 ${entry}，切换后不会生效。迁移步骤见 docs/local-launchd-ops.md 第 8 节`)
  }
  return { target, plist: value('path'), errLog: value('stderr path'), restart: ['/bin/launchctl', 'kickstart', '-k', target] }
}

// ---- command line --------------------------------------------------------------------------------------------------

function parse(argv) {
  const text = { type: 'string' }
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      init: { type: 'boolean' }, wait: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      'build-only': { type: 'boolean' }, progress: { type: 'boolean' }, tag: text, delay: text, window: text, stable: text, keep: text, repo: text, releases: text, 'data-dir': text, port: text,
      label: text, 'restart-command': text, 'err-log': text,
    },
  })
  if (values.help) return { help: true }
  for (const [name, value] of Object.entries(values)) if (typeof value === 'string' && !value.trim()) throw new Error(`--${name} 的值是空的`)
  if (values.tag ? positionals.length : positionals.length !== 1 || !positionals[0].trim()) throw new Error('需要且只能给出一个提交或引用，或者改用 --tag')
  if (values.tag && !RELEASE_TAG.test(values.tag)) throw new Error('--tag 必须是 vX.Y.Z 形式的正式版标签')
  if (values.tag && values.repo) throw new Error('--tag 从公开仓下载，不能与 --repo 同时使用')
  if (values.progress && !values.json) throw new Error('--progress 要与 --json 一起用')
  const number = (name, fallback, min, max) => {
    const n = Number(values[name] ?? fallback)
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name} 必须是 ${min} 到 ${max} 的整数`)
    return n
  }
  const custom = values['restart-command']
  if (custom && values.label) throw new Error('--label 与 --restart-command 只能选一个')
  if (values['err-log'] && !custom) throw new Error('--err-log 只与 --restart-command 一起用，launchd 的日志路径会自动读取')
  if (values.init && (custom || values.wait || values.label)) throw new Error('--init 不重启进程，不能与 --wait、--label、--restart-command 同时使用')
  const buildOnly = Boolean(values['build-only'])
  if (buildOnly && (values.init || values.wait || custom || values.label)) throw new Error('--build-only 不切换也不重启，不能与 --init、--wait、--label、--restart-command 同时使用')
  if (!values.init && !buildOnly && !custom && process.platform !== 'darwin') throw new Error('launchd 只在 macOS 可用，其他系统请给出 --restart-command')
  return {
    ref: positionals[0], tag: values.tag, buildOnly, progress: Boolean(values.progress),
    init: Boolean(values.init), wait: Boolean(values.wait), json: Boolean(values.json), custom,
    label: values.label ?? DEFAULT_SERVICE_LABEL, errLog: values['err-log'] ? resolve(values['err-log']) : '',
    repo: resolve(values.repo ?? REPO_ROOT), releases: resolve(values.releases ?? join(KERNEL_HOME, 'releases')),
    dataDir: resolve(values['data-dir'] ?? (process.env.INFINITE_CODE_DATA_DIR || DEFAULT_DATA_DIR)),
    port: number('port', process.env.INFINITE_CODE_PORT || DEFAULT_PORT, 1, 65535), keep: number('keep', 3, 2, 20),
    delayMs: number('delay', 0, 0, 3600) * 1000, windowMs: number('window', 120, 1, 3600) * 1000, stableMs: number('stable', 5, 1, 600) * 1000,
  }
}

/** Everything before the switch. Returns the plan for the watchdog, or what --init or --build-only made. */
async function prepare(o, step) {
  if (isInsideStudioPlugins(o.dataDir) || isInsideStudioPlugins(o.releases)) throw new Error('拒绝操作 Studio 插件目录')
  if (o.tag) step('resolve')
  const source = o.tag ? await resolveRelease(o.tag) : null
  const built = !source && COMMIT_SHA.test(o.ref) && readReleaseMeta(join(o.releases, o.ref))?.commitSha === o.ref
  const to = source?.commit ?? (built ? o.ref : run('git', ['-C', o.repo, 'rev-parse', '--verify', `${o.ref}^{commit}`]))
  mkdirSync(o.releases, { recursive: true })
  const releases = realpathSync(o.releases)
  const lock = lockReleases(releases)
  try {
    const from = readCurrent(releases)
    if (o.init && from) throw new Error(`current 已指向 ${from}，--init 只用于首次启用`)
    if (!o.init && !o.buildOnly && !from) throw new Error('还没有 current，没有可以回滚的版本。首次启用请加 --init，步骤见 docs/local-launchd-ops.md 第 8 节')
    if (from === to) throw new Error(`${to} 已经是当前版本。只想重启请用 scripts/kernel-restart-delayed.mjs`)
    if (from && !o.buildOnly) assertRollbackReady(releases, from)
    if (from && o.buildOnly && !readReleaseMeta(join(releases, from))) throw new Error(`当前版本的发布目录 ${from} 不完整，失败时无法回滚`)
    const service = o.init || o.buildOnly ? null : o.custom
      ? { restart: ['/bin/sh', '-c', o.custom], errLog: o.errLog }
      : launchdService({ label: o.label, releases: o.releases })
    const release = await prepareRelease({ repo: o.repo, sha: to, releases, source, step })
    if (o.buildOnly) return { status: 'built', ok: true, from, to, reused: release.reused, dir: release.dir, source: readReleaseMeta(release.dir).source ?? null }
    step('backup')
    const backup = await createBackup({ dataDir: o.dataDir, kind: 'deploy', ...(from ? { commit: from } : {}) })
    if (o.init) pointCurrent(releases, to)
    const startedAt = new Date().toISOString()
    return {
      id: `${startedAt.replace(/[-:.]/g, '')}-${to.slice(0, 12)}`, status: o.init ? 'initialized' : 'scheduled', ok: null, from, to,
      reused: release.reused, startedAt, releases, dataDir: o.dataDir, backup: backup.path, port: o.port,
      ...(service && {
        restart: service.restart, errLog: service.errLog, ...(service.plist && { service: { target: service.target, plist: service.plist } }),
        delayMs: o.delayMs, windowMs: o.windowMs, stableMs: o.stableMs, keep: o.keep,
      }),
    }
  } finally {
    lock.release()
  }
}

/** Starts the watchdog in a session of its own and returns once it has taken over. */
async function handOver(plan, file) {
  mkdirSync(join(plan.releases, 'reports'), { recursive: true })
  writeReport(file, plan)
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', WATCHDOG, file], {
    cwd: plan.releases, detached: true, stdio: 'ignore', env: buildSafeEnv(),
  })
  const exited = once(child, 'exit')
  exited.catch(() => {})
  const read = () => JSON.parse(readFileSync(file, 'utf8'))
  const deadline = performance.now() + HANDOVER_TIMEOUT_MS
  while (read().status === 'scheduled') {
    if (child.exitCode !== null || child.signalCode || !child.pid || performance.now() > deadline) {
      child.kill('SIGKILL')
      throw new Error('观察进程没有启动，没有切换版本')
    }
    await sleep(50)
  }
  return { child, exited, read }
}

const RESULTS = {
  deployed: '部署成功', aborted: '没有切换，运行中的版本未受影响', rolled_back: '新版未通过观察，已回滚到上一版本',
  rollback_failed: '新版未通过观察，上一版本也没有恢复应答，需要人工处理',
}

/** The report for a person. Red where somebody has to act. */
export function describe(report, color = false) {
  const red = text => (color ? `\x1b[31m${text}\x1b[0m` : text)
  const refused = report.rollbackFailure?.reason === 'not_started'
  const result = refused ? '新版部署失败，已拒绝回切，需要人工处理' : RESULTS[report.status]
  const lines = [report.ok ? result : red(result)]
  if (report.running) lines.push(`正在运行：${report.running.sha}（pid ${report.running.pid}）`)
  if (report.failure) lines.push(`${report.status === 'aborted' ? '中止原因' : '新版失败原因'}：${report.failure.detail}`)
  if (report.rollbackFailure) lines.push(refused ? report.rollbackFailure.detail : `回滚后的状态：${report.rollbackFailure.detail}`)
  if (report.database) {
    const { note, restoreRequired, restoreCommand } = report.database
    lines.push(restoreRequired === false ? note : red(note), `人工恢复命令：${restoreCommand}`)
  }
  for (const error of report.cleanup?.errors ?? []) lines.push(`旧版本未能清理：${error}`)
  return lines.map(line => `[deploy-release] ${line}`).join('\n')
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let options
  try {
    options = parse(process.argv.slice(2))
  } catch (err) {
    console.error(`[deploy-release] ${err.message}\n${USAGE}`)
    process.exit(2)
  }
  if (options.help) {
    console.log(USAGE)
    process.exit(0)
  }
  const print = (value, text) => console.log(options.json ? JSON.stringify(value) : text)
  // Written at once: the build that follows blocks this process.
  const step = (name, detail) => { if (options.progress) writeSync(1, JSON.stringify({ step: name, ...detail }) + '\n') }
  try {
    const plan = await prepare(options, step)
    if (options.buildOnly) {
      print(plan, `[deploy-release] 发布目录已准备好，没有切换：${plan.dir}`)
    } else if (options.init) {
      print(plan, `[deploy-release] current 已指向 ${plan.to}，没有重启任何进程。部署前备份：${plan.backup}\n[deploy-release] 接着按 docs/local-launchd-ops.md 第 8 节切换 LaunchAgent`)
    } else {
      const file = join(plan.releases, 'reports', `${plan.id}.json`)
      const { child, exited, read } = await handOver(plan, file)
      if (options.wait) await exited
      else child.unref()
      const report = read()
      if (EXIT_CODES[report.status] === undefined) {
        if (options.wait) throw new Error(`观察进程中途退出，停在 ${report.status}，请人工核对。报告：${file}`)
        print({ ...report, report: file }, `[deploy-release] 已交给观察进程（pid ${child.pid}），${options.delayMs / 1000} 秒后切换到 ${plan.to}\n[deploy-release] 结果写入 ${file}`)
      } else {
        print({ ...report, report: file }, `${describe(report, process.stdout.isTTY)}\n[deploy-release] 报告：${file}`)
        process.exitCode = EXIT_CODES[report.status]
      }
    }
  } catch (err) {
    if (options.json) console.log(JSON.stringify({ ok: false, error: String(err?.message || err) }))
    else console.error(`[deploy-release] 未完成：${err?.message || err}`)
    process.exitCode = 1
  }
}
