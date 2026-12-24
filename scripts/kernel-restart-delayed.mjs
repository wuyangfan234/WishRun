#!/usr/bin/env node
// Delayed macOS LaunchAgent kernel restart helper. Zero dependencies.
//
// Restarts whatever the LaunchAgent starts now, and does not look at the outcome. To put another version live, use
// scripts/deploy-release.mjs (#361): it switches releases, watches the new process and rolls back.
//
//   node scripts/kernel-restart-delayed.mjs [--delay <秒>] [--dry-run]
//   node scripts/kernel-restart-delayed.mjs --help
//
// Default delay: 45s (minimum 30s) so an in-flight deploy report finishes streaming and persisting
// before `launchctl kickstart -k` stops the resident kernel.
// --dry-run validates arguments and prints the planned delay, schedule time, and command without spawning
// (works on non-macOS hosts including Linux CI). Real scheduling requires macOS (darwin) and launches
// `/bin/sh -c 'sleep <delay>; launchctl kickstart -k "gui/$(id -u)/ai.infinite-code.kernel"'` detached
// with ignored stdio, unref, and a minimal allowlisted environment so no credentials leak.
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_DELAY_SECONDS = 45
export const MIN_DELAY_SECONDS = 30
export const MAX_DELAY_SECONDS = 2_147_483_647
export const DEFAULT_SERVICE_LABEL = 'ai.infinite-code.kernel'
export const SAFE_SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'

const SAFE_ENV_KEYS = Object.freeze(['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR'])
const SERVICE_LABEL_RE = /^[A-Za-z0-9._-]+$/

export const HELP_TEXT = [
  '用法：node scripts/kernel-restart-delayed.mjs [--delay <秒>] [--dry-run]',
  '',
  '在 macOS 上以 detached 后台方式延迟重启常驻 WishRun 内核（LaunchAgent），',
  '避免内核关闭过早截断正在流式输出的交付报告。',
  '只重启当前版本，不检查结果。部署新版本请用 scripts/deploy-release.mjs，它带观察与自动回滚。',
  '',
  '选项：',
  `  --delay <秒>   延迟秒数，整数，默认 ${DEFAULT_DELAY_SECONDS}，最小 ${MIN_DELAY_SECONDS}（支持 --delay=<秒>）`,
  '  --dry-run      仅校验参数并打印延迟、调度时间与命令，不启动任何进程（跨平台可运行）',
  '  --help, -h     显示本帮助并退出',
  '',
  '运维建议：先在任务卡落盘交付报告，再执行本脚本（推荐默认 45 秒）；恢复后只做只读核验、不二次重启。',
].join('\n')

export function validateDelay(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      return { ok: false, error: `--delay 必须为有效数字（整数秒，且不小于 ${MIN_DELAY_SECONDS}），收到：${String(raw)}` }
    }
    if (!Number.isInteger(raw)) {
      return { ok: false, error: `--delay 必须为整数秒（当前值：${raw}）` }
    }
    if (!Number.isSafeInteger(raw) || raw > MAX_DELAY_SECONDS) {
      return { ok: false, error: `--delay 超出允许范围（最大 ${MAX_DELAY_SECONDS} 秒，当前值：${raw}）` }
    }
    const normalized = raw === 0 ? 0 : raw
    if (normalized < MIN_DELAY_SECONDS) {
      return { ok: false, error: `--delay 不能小于 ${MIN_DELAY_SECONDS} 秒（当前值：${normalized}）` }
    }
    return { ok: true, value: normalized }
  }

  if (typeof raw !== 'string' || raw.length === 0) {
    return { ok: false, error: '--delay 缺少参数值' }
  }
  if (/^[+-]?\d+\.\d+$/.test(raw)) {
    return { ok: false, error: `--delay 必须为整数秒（当前值：${raw}）` }
  }
  if (!/^[+-]?\d+$/.test(raw)) {
    return { ok: false, error: `--delay 必须为数字（整数秒，且不小于 ${MIN_DELAY_SECONDS}），收到：${JSON.stringify(raw)}` }
  }
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n > MAX_DELAY_SECONDS) {
    return { ok: false, error: `--delay 超出允许范围（最大 ${MAX_DELAY_SECONDS} 秒，当前值：${raw}）` }
  }
  const normalized = n === 0 ? 0 : n
  if (normalized < MIN_DELAY_SECONDS) {
    return { ok: false, error: `--delay 不能小于 ${MIN_DELAY_SECONDS} 秒（当前值：${normalized}）` }
  }
  return { ok: true, value: normalized }
}

export function parseArgs(argv) {
  if (!Array.isArray(argv)) {
    return { ok: false, error: '参数列表无效' }
  }
  let delaySeconds = DEFAULT_DELAY_SECONDS
  let dryRun = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      return { ok: true, help: true }
    }
    if (arg === '--dry-run') {
      dryRun = true
      continue
    }
    if (arg === '--delay') {
      const next = argv[i + 1]
      if (next === undefined || /^--/.test(next) || /^-[a-zA-Z?]/.test(next)) {
        return {
          ok: false,
          error: next === undefined ? '--delay 缺少参数值' : `--delay 缺少参数值（紧随参数为 ${JSON.stringify(next)}）`,
        }
      }
      const checked = validateDelay(next)
      if (!checked.ok) return checked
      delaySeconds = checked.value
      i += 1
      continue
    }
    if (arg.startsWith('--delay=')) {
      const checked = validateDelay(arg.slice('--delay='.length))
      if (!checked.ok) return checked
      delaySeconds = checked.value
      continue
    }
    return { ok: false, error: `未知参数：${arg}` }
  }

  return { ok: true, help: false, delaySeconds, dryRun }
}

export function formatShanghaiIso(ms) {
  const shifted = new Date(ms + 8 * 3600_000)
  return `${shifted.toISOString().slice(0, 19)}+08:00`
}

export function buildRestartPlan(delaySeconds, { now = Date.now(), label = DEFAULT_SERVICE_LABEL } = {}) {
  const checked = validateDelay(delaySeconds)
  if (!checked.ok) throw new RangeError(checked.error)
  if (typeof label !== 'string' || !SERVICE_LABEL_RE.test(label)) {
    throw new TypeError(`无效的服务标签：${String(label)}`)
  }
  const scheduledAtMs = Number.isFinite(now) ? now : Date.now()
  const expectedRestartAtMs = scheduledAtMs + checked.value * 1000
  const shell = '/bin/sh'
  const shellCommand = `sleep ${checked.value}; launchctl kickstart -k "gui/$(id -u)/${label}"`
  const args = ['-c', shellCommand]
  const displayCommand = `${shell} -c '${shellCommand}'`
  return {
    delaySeconds: checked.value,
    label,
    shell,
    shellCommand,
    args,
    displayCommand,
    scheduledAtMs,
    scheduledAtIso: formatShanghaiIso(scheduledAtMs),
    scheduledAtUtc: new Date(scheduledAtMs).toISOString(),
    expectedRestartAtMs,
    expectedRestartAtIso: formatShanghaiIso(expectedRestartAtMs),
    expectedRestartAtUtc: new Date(expectedRestartAtMs).toISOString(),
  }
}

export function buildSafeEnv(sourceEnv = process.env) {
  const out = { PATH: SAFE_SYSTEM_PATH }
  for (const key of SAFE_ENV_KEYS) {
    const val = sourceEnv?.[key]
    if (typeof val === 'string' && val.length > 0) out[key] = val
  }
  return out
}

export function scheduleDelayedRestart({
  delaySeconds = DEFAULT_DELAY_SECONDS,
  dryRun = false,
  platform = process.platform,
  now = Date.now(),
  label = DEFAULT_SERVICE_LABEL,
  env = process.env,
  spawnFn = spawn,
} = {}) {
  let plan
  try {
    plan = buildRestartPlan(delaySeconds, { now, label })
  } catch (err) {
    return { ok: false, exitCode: 2, error: err instanceof Error ? err.message : String(err) }
  }

  if (dryRun) {
    return { ok: true, dryRun: true, plan, pid: null }
  }

  if (platform !== 'darwin') {
    return {
      ok: false,
      exitCode: 1,
      plan,
      error: `延迟重启真实调度仅支持 macOS (darwin)，当前平台为 ${platform}；如需校验参数与命令请使用 --dry-run`,
    }
  }

  let child
  try {
    child = spawnFn(plan.shell, plan.args, {
      detached: true,
      stdio: 'ignore',
      env: buildSafeEnv(env),
    })
  } catch (err) {
    return {
      ok: false,
      exitCode: 1,
      plan,
      error: `启动延迟重启进程失败：${err instanceof Error ? err.message : String(err)}`,
    }
  }

  if (typeof child?.on === 'function') child.on('error', () => {})
  if (!child || typeof child.pid !== 'number' || child.pid <= 0) {
    return { ok: false, exitCode: 1, plan, error: '启动延迟重启进程失败：未获取到有效子进程 PID' }
  }
  if (typeof child.unref === 'function') child.unref()
  return { ok: true, dryRun: false, plan, pid: child.pid }
}

function formatPlanOutput(result) {
  const { plan, dryRun, pid } = result
  const lines = [
    dryRun
      ? '[kernel-restart-delayed] status: dry-run（仅演练，未启动后台进程）'
      : `[kernel-restart-delayed] status: scheduled（已分离后台调度，立即返回，pid=${pid}）`,
    `[kernel-restart-delayed] delay: ${plan.delaySeconds}s`,
    `[kernel-restart-delayed] scheduledAt: ${plan.scheduledAtIso} (${plan.scheduledAtUtc})`,
    `[kernel-restart-delayed] expectedRestartAt: ${plan.expectedRestartAtIso} (${plan.expectedRestartAtUtc})`,
    `[kernel-restart-delayed] command: ${plan.displayCommand}`,
  ]
  return `${lines.join('\n')}\n`
}

export function runCli(argv, deps = {}) {
  const parsed = parseArgs(argv)
  if (!parsed.ok) {
    return {
      exitCode: 2,
      stdout: '',
      stderr: `[kernel-restart-delayed] 参数错误：${parsed.error}\n[kernel-restart-delayed] 使用 --help 查看用法。\n`,
      result: parsed,
    }
  }
  if (parsed.help) {
    return {
      exitCode: 0,
      stdout: `${HELP_TEXT}\n`,
      stderr: '',
      result: parsed,
    }
  }

  const result = scheduleDelayedRestart({
    delaySeconds: parsed.delaySeconds,
    dryRun: parsed.dryRun,
    platform: deps.platform ?? process.platform,
    now: deps.now ?? Date.now(),
    label: deps.label ?? DEFAULT_SERVICE_LABEL,
    env: deps.env ?? process.env,
    spawnFn: deps.spawnFn ?? spawn,
  })

  if (!result.ok) {
    return {
      exitCode: result.exitCode || 1,
      stdout: '',
      stderr: `[kernel-restart-delayed] ${result.error}\n`,
      result,
    }
  }

  return {
    exitCode: 0,
    stdout: formatPlanOutput(result),
    stderr: '',
    result,
  }
}

function isMainModule() {
  if (!process.argv[1]) return false
  const selfPath = fileURLToPath(import.meta.url)
  const entryPath = resolve(process.argv[1])
  try {
    return realpathSync(entryPath) === realpathSync(selfPath)
  } catch {
    return entryPath === selfPath
  }
}

if (isMainModule()) {
  const out = runCli(process.argv.slice(2))
  if (out.stdout) process.stdout.write(out.stdout)
  if (out.stderr) process.stderr.write(out.stderr)
  process.exitCode = out.exitCode
}
