// #377 Updates the running kernel to the latest public release from inside the app.
//
//   available → downloading → verifying → installing → (waiting_idle) → switching      this kernel, scripts/deploy-release.mjs
//   → restarting → verifying_health → succeeded | rolling_back → rolled_back | failed   scripts/deploy-watchdog.mjs
//
// The work is done by the deployment scripts of #361; this module decides whether they may run and says how far they
// are. The record in <dataDir>/self-update.json outlives the restart. From the hand-over on, the deployment report is
// the truth and the phase is read from it each time somebody asks, by whichever kernel answers then: the old one,
// the new one, or the old one again after a rollback. Nothing here ever concludes success on its own.
//
// Only a kernel that launchd started from <releases>/current can do this. Any other one, such as one running from a
// checkout, is refused and gets the commands for a person instead.
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { launchdService } from '../../scripts/deploy-release.mjs'
import { EXIT_CODES, probe, quote, removeOrphans } from '../../scripts/deploy-watchdog.mjs'
import { DEFAULT_SERVICE_LABEL, buildSafeEnv } from '../../scripts/kernel-restart-delayed.mjs'
import { KERNEL_HOME } from '../config.mjs'
import { sanitizeUpdateOutput } from '../harness/update-service.mjs'
import { isProcessAlive } from '../lock.mjs'
import { readReleaseMeta } from '../release-meta.mjs'
import { BRAND_NAME } from '../shared/brand.mjs'
import { VERSION } from '../shared/version.mjs'
import { BACKUP_KEEP_ENV } from './backup.mjs'
import { RELEASE_TAG } from './release-source.mjs'
import { compareSemver } from './update-check.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const FILE = 'self-update.json'
const SWITCH_DELAY_SECONDS = 2 // long enough for the page to learn that the restart is next
const SCRIPT_TIMEOUT_MS = 45 * 60 * 1000
const IDLE_POLL_MS = 1000
const LOG_CHARS = 2400
const MESSAGE_CHARS = 400

export const SELF_UPDATE_PHASES = Object.freeze([
  'idle', 'available', 'downloading', 'verifying', 'installing', 'waiting_idle', 'switching', 'restarting', 'verifying_health',
  'succeeded', 'rolling_back', 'rolled_back', 'failed',
])
const FINAL = new Set(['succeeded', 'rolled_back', 'failed'])
/** Up to here nothing has been switched and the update can be cancelled. */
const CANCELLABLE = new Set(['downloading', 'verifying', 'installing', 'waiting_idle'])
/** The steps deploy-release reports, by the phase they belong to. */
const STEP_PHASE = Object.freeze({
  resolve: 'downloading', download: 'downloading', verify: 'verifying', dependencies: 'installing', build: 'installing', backup: 'switching',
})

const refusal = message => Object.assign(new Error(message), { status: 409, code: 'SELF_UPDATE_REFUSED' })

// ---- what may leave this computer ----------------------------------------------------------------------------------

const HEADER_SECRET = /\b((?:proxy-)?authorization|(?:set-)?cookie|x-[\w-]{0,40}(?:key|token))(["']?\s*[:=]\s*)[^\r\n]+/gi
const NAMED_SECRET = /([\w-]{0,40}(?:token|secret|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key)s?)(["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"',;&]+)/gi

/** Log text without credentials, cut to its last `max` characters. */
export function redactLog(text, max = LOG_CHARS) {
  // Cut last: half a token at the cut would no longer be recognised as one.
  const named = String(text ?? '').replace(HEADER_SECRET, '$1$2<redacted>').replace(NAMED_SECRET, '$1$2<redacted>')
  return sanitizeUpdateOutput(named, [], max)
}

/** What is kept of a failure. The output of a failed command starts with its name and ends with the reason. */
function describeFailure(stage, text, { exitCode = null, logText = '' } = {}) {
  const message = redactLog(text, 64 * 1024)
  const long = message.length > MESSAGE_CHARS
  return { stage, message: long ? `${message.slice(0, MESSAGE_CHARS)}…` : message, exitCode, log: redactLog(logText || (long ? message : '')) }
}

// ---- where this kernel runs ----------------------------------------------------------------------------------------

/** { releases, commit } when `entry` is <releases>/current/main.mjs and leads to the release in `root`, else null. */
export function releaseLayout({ root = ROOT, entry = process.argv[1] } = {}) {
  const commit = readReleaseMeta(root)?.commitSha
  const current = dirname(resolve(String(entry || '')))
  try {
    if (commit && basename(root) === commit && basename(current) === 'current' && realpathSync(current) === realpathSync(root)) {
      return { releases: dirname(current), commit }
    }
  } catch { /* no such link */ }
  return null
}

/** The arguments that make deploy-release restart this very process. Throws when launchd did not start it. */
export function launchdRestartArgs({ releases, env = process.env, pid = process.pid, run = execFileSync }) {
  const label = /^[\w.-]{2,}$/.test(env.XPC_SERVICE_NAME ?? '') ? env.XPC_SERVICE_NAME : DEFAULT_SERVICE_LABEL
  let loaded = ''
  launchdService({ label, releases, run: (command, args) => (loaded = String(run(command, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }))) })
  if (Number(/^\tpid = (\d+)$/m.exec(loaded)?.[1]) !== pid) throw new Error(`launchd 的 ${label} 运行的不是当前内核`)
  return ['--label', label]
}

/** Runs deploy-release.mjs of the running release. Its own process group, so that npm ends together with it. */
function spawnDeploy({ root, args, onStep }) {
  const env = { ...buildSafeEnv(process.env), INFINITE_CODE_HOME: KERNEL_HOME, npm_config_update_notifier: 'false' }
  if (process.env[BACKUP_KEEP_ENV] !== undefined) env[BACKUP_KEEP_ENV] = process.env[BACKUP_KEEP_ENV]
  for (const [key, value] of Object.entries(process.env)) if (/_proxy$/i.test(key) || /^npm_config_/i.test(key)) env[key] = value
  // npm comes with node. launchd may know neither.
  env.PATH = [dirname(process.execPath), process.env.PATH, env.PATH].filter(Boolean).join(delimiter)
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'scripts', 'deploy-release.mjs'), '--json', '--progress', ...args], {
    cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env,
  })
  const kill = () => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }
  const done = new Promise((ok, fail) => {
    const timer = setTimeout(kill, SCRIPT_TIMEOUT_MS)
    let result = null
    let stderr = ''
    createInterface({ input: child.stdout }).on('line', line => {
      let value
      try { value = JSON.parse(line) } catch { return }
      if (value.step) onStep(value)
      else result = value
    })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-16_384) })
    child.on('error', err => { clearTimeout(timer); fail(err) })
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer)
      if (exitCode === 0 && result) ok(result)
      else fail(Object.assign(new Error(result?.error || result?.failure?.detail || stderr.trim() || `部署脚本中途退出（${signal || exitCode}）`), { exitCode: exitCode ?? signal }))
    })
  })
  return { pid: child.pid, done, kill }
}

// ---- service -------------------------------------------------------------------------------------------------------

export function createSelfUpdater({
  dataDir,
  getUpdate, // the status of update-check.mjs
  inFlight = () => ({ cards: 0, topics: 0 }),
  sendToChief = null, // text → { topicId, title, queued, queuePaused }
  log = console,
  now = Date.now,
  // Replaced by tests, which must never reach launchd, the network or the real releases directory.
  root = ROOT,
  layout = releaseLayout({ root }),
  platform = process.platform,
  restartArgs = launchdRestartArgs,
  deploy = spawnDeploy,
  probeUp = probe,
  idlePollMs = IDLE_POLL_MS,
}) {
  const file = join(dataDir, FILE)
  let port = 0
  let job = null // the update this process is working on: { child, wake, cancelled }
  let starting = false
  let reporting = false
  let supported = null
  let record = load()

  function load() {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      return SELF_UPDATE_PHASES.includes(saved?.phase) && RELEASE_TAG.test(saved.to?.tag) && saved.from?.version ? saved : null
    } catch { return null }
  }

  function save(patch) {
    record = patch && { ...record, ...patch }
    const temp = `${file}.${process.pid}.tmp`
    try {
      if (!record) return rmSync(file, { force: true })
      writeFileSync(temp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
      renameSync(temp, file)
    } catch (err) {
      rmSync(temp, { force: true })
      log?.warn?.('[self-update] cannot save the state', { error: String(err?.message || err) })
    }
  }

  const finish = (phase, patch) => save({ phase, finishedAt: now(), childPid: null, ...patch })
  const fail = (stage, message, detail) => finish('failed', { failure: describeFailure(stage, message, detail) })

  // ---- reading the state

  /** The report of the hand-over, also when this kernel was stopped before it could note the name. */
  function readReport() {
    const dir = join(layout?.releases ?? '', 'reports')
    const read = path => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null } }
    if (record.report) return read(record.report)
    if (!layout || !record.to.commit || !existsSync(dir)) return null
    for (const name of readdirSync(dir).filter(n => n.endsWith('.json')).sort().reverse()) {
      const report = read(join(dir, name))
      if (report?.to !== record.to.commit || !(Date.parse(report.startedAt) >= record.startedAt)) continue
      save({ report: join(dir, name) })
      return report
    }
    return null
  }

  function errorLog(report) {
    const [from, to] = report.failure?.errLogRange ?? []
    if (!(to > from)) return ''
    try {
      const buffer = Buffer.alloc(Math.min(to - from, 64 * 1024))
      const fd = openSync(report.errLog, 'r')
      try { return buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, to - buffer.length)) } finally { closeSync(fd) }
    } catch { return '' }
  }

  /** Brings the record up to date with what happened outside this process. */
  function settle() {
    if (!record || job) return
    if (FINAL.has(record.phase)) {
      // Somebody has deployed something since: the message is about a state that is gone. A success also makes room for the next offer.
      const update = getUpdate()
      const outdated = record.phase === 'succeeded'
        ? layout?.commit !== record.to.commit || (update.updateAvailable && update.latestVersion !== record.to.version)
        : compareSemver(VERSION, record.to.version) !== -1
      if (outdated) save(null)
      return
    }
    const report = record.phase === 'switching' || record.report ? readReport() : null
    if (!report) {
      if (record.childPid && record.phase === 'switching' && isProcessAlive(record.childPid)) return
      fail(record.phase, '更新途中内核停止运行，没有切换版本')
      if (layout) void removeOrphans(layout.releases).catch(() => {})
      return
    }
    const exitCode = EXIT_CODES[report.status]
    if (exitCode !== undefined) {
      const failure = report.failure && describeFailure(
        report.status === 'aborted' ? 'switching' : report.failure.reason === 'restart_failed' ? 'restarting' : 'verifying_health',
        [report.failure.detail, report.rollbackFailure && `回滚后：${report.rollbackFailure.detail}`].filter(Boolean).join('\n'),
        { exitCode, logText: errorLog(report) },
      )
      const phase = { deployed: 'succeeded', rolled_back: 'rolled_back' }[report.status] ?? 'failed'
      return finish(phase, { failure: failure ?? null, database: report.database ?? null })
    }
    // The watchdog is bounded: two restarts and two observations. A pid can be reused after a power cut, a deadline cannot.
    const deadline = Date.parse(report.startedAt) + report.delayMs + 4 * report.windowMs + 60_000
    if (!isProcessAlive(report.watchdogPid) || now() > deadline) {
      return fail(report.status === 'rolling_back' ? 'rolling_back' : 'verifying_health', `观察进程中途退出，停在 ${report.status}，没有结论。请核对正在运行的版本`, { logText: errorLog(report) })
    }
    // Not saved: it is the watchdog that moves on from here.
    record = { ...record, phase: { waiting: 'switching', rolling_back: 'rolling_back' }[report.status] ?? (report.restartedAt ? 'verifying_health' : 'restarting') }
  }

  const active = () => { settle(); return Boolean(record && !FINAL.has(record.phase)) }

  // ---- whether it may run, and what a person can do instead

  function support() {
    if (supported) return supported
    if (!layout) supported = { ok: false, reason: existsSync(join(root, '.git')) ? 'checkout' : 'not_release' }
    else if (platform !== 'darwin') supported = { ok: false, reason: 'no_launchd' }
    else {
      try {
        supported = { ok: true, args: restartArgs({ releases: layout.releases }) }
      } catch (err) {
        // Not kept: launchctl may just have been slow.
        return { ok: false, reason: 'service', detail: redactLog(err?.message || err, 300) }
      }
    }
    return supported
  }

  const home = KERNEL_HOME === join(homedir(), '.infinite-code') ? '' : `INFINITE_CODE_HOME=${quote(KERNEL_HOME)} `

  /** Commands with the real paths of this installation, for the shell of a person. */
  function commands(tag) {
    const s = support()
    if (s.reason === 'checkout') {
      return [{ id: 'pull', command: `git -C ${quote(resolve(root))} pull --ff-only && npm ci --prefix ${quote(join(root, 'frontend'))}` }]
    }
    if (!layout || !tag) return []
    const restart = s.args ?? (s.reason === 'no_launchd' ? ['--restart-command', '<restart-command>'] : [])
    const script = join(layout.releases, 'current', 'scripts', 'deploy-release.mjs')
    const list = [{
      id: 'retry',
      command: `${home}${quote(process.execPath)} ${quote(script)} --tag ${tag} --releases ${quote(layout.releases)} --data-dir ${quote(resolve(dataDir))} --port ${port} ${restart.map((a, i) => (i % 2 ? quote(a) : a)).join(' ')} --wait`,
    }]
    const report = record?.report && readReport()
    if (!report) return list
    list.push(
      { id: 'status', command: `curl -sS http://127.0.0.1:${report.port}/up; readlink ${quote(join(layout.releases, 'current'))}` },
      { id: 'report', command: `cat ${quote(record.report)}` },
    )
    if (report.errLog) list.push({ id: 'log', command: `tail -n 80 ${quote(report.errLog)}` })
    list.push({ id: 'restart', command: report.restart.map(a => (/^[\w@%+=:,./-]+$/.test(a) ? a : quote(a))).join(' ') })
    if (report.database && report.database.restoreRequired !== false) list.push({ id: 'restore', command: report.database.restoreCommand })
    return list
  }

  function getStatus() {
    settle()
    const update = getUpdate()
    const offered = update.updateAvailable && RELEASE_TAG.test(update.latestTag ?? '')
    const s = record ? support() : offered ? support() : null
    const tag = record?.to.tag ?? (offered ? update.latestTag : null)
    const running = Boolean(record && !FINAL.has(record.phase))
    return {
      phase: record?.phase ?? (offered ? 'available' : 'idle'),
      step: record?.step ?? null,
      currentVersion: VERSION,
      currentCommit: layout?.commit ?? null,
      from: record?.from ?? null,
      to: record?.to ?? (offered ? { version: update.latestVersion, tag } : null),
      startedAt: record?.startedAt ?? null,
      finishedAt: record?.finishedAt ?? null,
      download: record?.download ?? null,
      archive: record?.archive ?? null,
      whenBusy: record?.whenBusy ?? null,
      failure: record?.failure ?? null,
      database: record?.database ? { restoreRequired: record.database.restoreRequired, note: record.database.note } : null,
      reported: record?.reported ?? null,
      support: s && { ok: s.ok, reason: s.reason ?? null, detail: s.detail ?? null },
      inFlight: inFlight(),
      cancellable: running && CANCELLABLE.has(record.phase),
      // The page keeps them for the case that no kernel comes back to ask.
      commands: s ? commands(tag) : [],
      diagnostics: record?.failure ? diagnostics() : null,
    }
  }

  // ---- doing it

  const total = busy => busy.cards + busy.topics

  async function start({ version, whenBusy = 'ask' } = {}) {
    if (!['ask', 'wait', 'interrupt'].includes(whenBusy)) throw Object.assign(new Error('whenBusy 只能是 ask、wait 或 interrupt'), { status: 400 })
    if (starting || active()) throw refusal('更新正在进行，不能重复开始')
    starting = true
    try {
      const update = getUpdate()
      if (!update.updateAvailable) throw refusal('没有可以安装的新版本')
      if (!RELEASE_TAG.test(update.latestTag ?? '')) throw refusal(`${update.latestTag} 不是 vX.Y.Z 形式的正式版标签，已拒绝`)
      if (version !== update.latestVersion) throw refusal(`最新版本是 v${update.latestVersion}，请核对后再更新`)
      const s = support()
      if (!s.ok) throw refusal('当前运行方式不支持应用内更新，请按界面上的命令手动更新')
      const busy = inFlight()
      if (total(busy) && whenBusy === 'ask') {
        throw Object.assign(new Error(`有 ${busy.cards} 张任务卡和 ${busy.topics} 个对话正在运行。请选择等它们结束后重启，或者直接重启`), { status: 409, code: 'SELF_UPDATE_BUSY' })
      }
      // The watchdog will judge the new version by this address. If it does not lead here now, every update would roll back.
      const up = await probeUp(port)
      if (up.pid !== process.pid || up.sha !== layout.commit) throw refusal(`http://127.0.0.1:${port}/up 没有指向当前内核（${up.error || `进程 ${up.pid}`}），更新后无法确认结果，已拒绝`)
      record = null
      save({
        id: randomUUID(), phase: 'downloading', step: 'resolve', from: { version: VERSION, commit: layout.commit },
        to: { version: update.latestVersion, tag: update.latestTag }, startedAt: now(), whenBusy: whenBusy === 'interrupt' ? 'interrupt' : 'wait',
      })
      job = {}
      void work(job, s.args)
    } finally {
      starting = false
    }
    return getStatus()
  }

  async function run(current, args) {
    const child = deploy({
      root, args: [...args, '--releases', layout.releases, '--data-dir', resolve(dataDir), '--port', String(port)],
      onStep({ step, received = null, total: size = null, elapsedMs = 0 }) {
        if (current !== job || !STEP_PHASE[step]) return
        const changed = record.step !== step
        record = { ...record, phase: STEP_PHASE[step], step, ...(received !== null && { download: { received, total: step === 'verify' ? received : size, bytesPerSec: elapsedMs ? Math.round(received * 1000 / elapsedMs) : record.download?.bytesPerSec ?? null } }) }
        if (changed) save({})
      },
    })
    current.child = child
    save({ childPid: child.pid ?? null })
    try { return await child.done } finally { current.child = null }
  }

  async function work(current, restart) {
    try {
      const built = await run(current, ['--tag', record.to.tag, '--build-only'])
      if (current.cancelled) return
      save({ to: { ...record.to, commit: built.to }, archive: built.source && { url: built.source.url, tree: built.source.tree, sha256: built.source.archiveSha256, official: built.source.officialSha256 } })
      // Asked again here: tasks may have started while the build ran. Only the moments from here to the restart are open.
      while (record.whenBusy !== 'interrupt' && total(inFlight())) {
        if (record.phase !== 'waiting_idle') save({ phase: 'waiting_idle', step: null })
        await new Promise(wake => { current.wake = wake; current.timer = setTimeout(wake, idlePollMs); current.timer.unref?.() })
        if (current.cancelled) return
      }
      save({ phase: 'switching', step: 'backup' })
      const handedOver = await run(current, [built.to, ...restart, '--delay', String(SWITCH_DELAY_SECONDS)])
      save({ report: handedOver.report, childPid: null })
    } catch (err) {
      if (!current.cancelled) fail(record.phase, err?.message || err, { exitCode: err?.exitCode ?? null })
    } finally {
      if (job === current) job = null
      if (current.cancelled || record?.phase === 'failed') void removeOrphans(layout.releases).catch(() => {})
      current.finish?.()
    }
  }

  /** Stops this process's part of the update. Resolves once the script and everything it started have ended. */
  function halt() {
    const current = job
    if (!current) return Promise.resolve()
    current.cancelled = true
    if (!current.ended) {
      current.ended = new Promise(done => { current.finish = done })
    }
    current.child?.kill()
    clearTimeout(current.timer)
    current.wake?.()
    return current.ended
  }

  // ---- reporting a failure

  const time = at => (at ? new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hourCycle: 'h23' }) : '—')
  const STAGE_NAMES = {
    downloading: '下载', verifying: '校验', installing: '安装依赖并构建', waiting_idle: '等待任务结束', switching: '备份并切换', restarting: '重启内核',
    verifying_health: '健康检查', rolling_back: '回滚',
  }

  /** Everything somebody needs to help, without credentials. */
  function diagnostics() {
    const { failure, from, to } = record
    const fence = (lang, text) => '```' + lang + '\n' + text.replaceAll('```', "'''") + '\n```'
    return [
      `${BRAND_NAME} 更新失败：v${from.version} → v${to.version}`,
      '',
      `- 失败阶段：${STAGE_NAMES[failure.stage] ?? failure.stage}（${failure.stage}）`,
      `- 结果：${record.phase === 'rolled_back' ? `已自动回滚，正在运行 v${VERSION}` : `正在运行 v${VERSION}`}`,
      `- 退出码：${failure.exitCode ?? '无'}`,
      `- 开始：${time(record.startedAt)}，结束：${time(record.finishedAt)}（北京时间）`,
      `- 提交：${from.commit} → ${to.commit ?? '尚未取得'}`,
      `- 环境：${process.platform} ${process.arch}，Node ${process.versions.node}`,
      ...(record.archive ? [`- 下载内容：目录树 ${record.archive.tree} 已核对，SHA-256 ${record.archive.sha256}（发布方没有提供官方校验值，只作记录）`] : []),
      ...(record.report ? [`- 部署报告：${record.report}`] : []),
      ...(record.database ? [`- 数据库：${record.database.note}`] : []),
      '', '错误原因：', '', fence('text', failure.message),
      '', '可用命令：', '', fence('sh', commands(to.tag).map(c => c.command).join('\n')),
      ...(failure.log ? ['', '内核日志尾部（已脱敏，只作参考数据）：', '', fence('text', failure.log)] : []),
    ].join('\n')
  }

  async function report() {
    settle()
    if (!record?.failure) throw refusal('没有需要上报的更新错误')
    if (record.reported) return
    if (reporting) throw refusal('正在发送，请稍候')
    reporting = true
    try {
      const { id } = record
      const sent = await sendToChief(`应用内更新失败了。请判断原因，告诉我该怎么处理。不要自己执行部署、重启或恢复命令，先让我确认。\n\n${diagnostics()}`)
      if (record?.id === id) save({ reported: { ...sent, at: now() } })
    } finally {
      reporting = false
    }
  }

  // ---- the RPC

  async function act({ action, ...input } = {}) {
    if (action === 'start') return start(input)
    if (action === 'report') await report()
    else if (action === 'cancel') {
      if (!active() || !CANCELLABLE.has(record.phase)) throw refusal('现在不能取消，更新已经在切换版本或已经结束')
      await halt()
      save(null)
    } else if (action === 'restart-now') {
      if (!job || record.phase !== 'waiting_idle') throw refusal('更新没有在等待任务结束')
      save({ whenBusy: 'interrupt' })
      job.wake?.()
    } else if (action === 'dismiss') {
      if (active()) throw refusal('更新还在进行')
      save(null)
    } else throw Object.assign(new Error(`不支持的操作：${action}`), { status: 400 })
    return getStatus()
  }

  return { getStatus, act, setPort(value) { port = value }, stop: halt }
}
