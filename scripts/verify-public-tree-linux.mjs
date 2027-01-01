#!/usr/bin/env node
// #605 Local Linux container preflight for the exported public tree, aligned with .github/workflows/ci.yml:
//
//   export public tree (at --ref) → single-baseline git bundle (no macOS AppleDouble ._ files)
//   → pinned Ubuntu container (--init, non-root runner, Node 22) → syntax check and frontend build
//
// Works with an existing Docker daemon (Docker Desktop / OrbStack / Linux Docker / running Colima), or with --colima
// to spin up and tear down an isolated short-path Colima VM (--ssh-config=false --mount none --activate=false).
// Zero third-party dependencies.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { makeRegisteredTemp, unregisterTemp } from '../src/shared/temp-registry.mjs'

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url))
const EXPORTER = 'scripts/export-public-tree.mjs'
const CI_WORKFLOW = '.github/workflows/ci.yml'
export const DEFAULT_NODE_LATEST = '22.24.0'

export const USAGE = `用法：node scripts/verify-public-tree-linux.mjs [选项]

在与 .github/workflows/ci.yml 对齐的 Linux 容器中检查入口语法并构建公开树。
公开树不含本仓测试，--suite、--render-slots、--node-floor 和测试文件参数均不再适用。

  --ref <提交>              要导出的提交，默认 HEAD
  --node 22                 仅支持 CI 的 Node 22
  --node-latest <x.y.z>     镜像内 22 精确版本，默认 ${DEFAULT_NODE_LATEST}
  --docker-host <地址>      指定 Docker daemon 地址（默认沿用 DOCKER_HOST 或当前 docker 上下文）
  --colima                  没有现成 Docker daemon 时，自动拉起隔离短路径 Colima（--ssh-config=false），结束即删
  --cpus <核>               仅 --colima：虚拟机 CPU 核数，默认 4
  --memory <GiB>            仅 --colima：虚拟机内存 GiB，默认 6
  --disk <GiB>              仅 --colima：虚拟机磁盘 GiB，默认 25
  --rebuild-image           忽略本地镜像缓存，强制重建
  --logs <目录>             把构建日志写到仓库外目录
  --repo <目录>             源仓库路径，默认本脚本所在仓库
  --work-dir <目录>         临时目录根（须在仓库外），默认系统临时目录
  --dry-run                 只导出校验并输出执行计划，不调用 Docker/Colima
  --json                    标准输出只打印 JSON 报告，进度写到标准错误

退出码：0 全部通过；1 导出校验或容器内构建失败；2 参数或运行环境错误`

/** The pinned runner and setup-node version come from the very commit being checked. */
export function parseCiBuild(yaml) {
  const jobs = yaml.split(/^jobs:\s*$/m)[1] ?? ''
  const ids = [...jobs.matchAll(/^  ([\w-]+):/gm)].map(m => m[1])
  const ubuntu = /^    runs-on: ubuntu-(\d+\.\d+)$/m.exec(jobs)?.[1]
  const node = /^          node-version: ['"]?(\d+)['"]?$/m.exec(jobs)?.[1]
  if (ids.length !== 1 || ids[0] !== 'build' || !ubuntu || node !== '22' || /^\s*matrix:/m.test(jobs)) {
    throw new Error(`无法从 ${CI_WORKFLOW} 解析单个 Ubuntu / Node 22 构建任务`)
  }
  return { ubuntu, node }
}

export function buildDockerfile({ ubuntu = '26.04', nodeLatest = DEFAULT_NODE_LATEST } = {}) {
  return `FROM ubuntu:${ubuntu}

ENV DEBIAN_FRONTEND=noninteractive
ARG NODE_LATEST=${nodeLatest}

RUN apt-get update && apt-get install -y --no-install-recommends \\
    bash ca-certificates curl git xz-utils \\
    && rm -rf /var/lib/apt/lists/*

RUN arch=$(dpkg --print-architecture) \\
    && case "$arch" in arm64) narch=arm64 ;; amd64) narch=x64 ;; *) exit 1 ;; esac \\
    && mkdir -p /opt/node-22 \\
    && curl -fsSL "https://nodejs.org/dist/v\${NODE_LATEST}/node-v\${NODE_LATEST}-linux-\${narch}.tar.xz" | tar -xJ --strip-components=1 -C /opt/node-22

RUN useradd -m -s /bin/bash runner && mkdir -p /work && chown runner:runner /work
USER runner
WORKDIR /work
`
}

export function imageTagFor(dockerfile) {
  const hash = createHash('sha256').update(dockerfile).digest('hex').slice(0, 12)
  return `wishrun-public-ci:${hash}`
}

/** Container entrypoint script mirroring .github/workflows/ci.yml steps. */
export function buildContainerScript() {
  return `#!/usr/bin/env bash
set -euo pipefail
export PATH="/opt/node-22/bin:$PATH"
export CI=true

git clone -q -b main /work/public-tree.bundle /work/repo
cd /work/repo

echo "=== STEP: Node version ==="
node --version

echo "=== STEP: Syntax check entrypoint ==="
node --check main.mjs

echo "=== STEP: Install frontend build dependencies ==="
npm ci --prefix frontend --no-audit --no-fund

echo "=== STEP: Build web/dist ==="
node frontend/build.mjs
`
}

function assertOutsideRepo(target, repo, flag) {
  const abs = resolve(target)
  let anchor = abs
  while (!existsSync(anchor)) anchor = dirname(anchor)
  const real = join(realpathSync(anchor), abs.slice(anchor.length))
  if (real === repo || real.startsWith(`${repo}${sep}`)) throw new Error(`${flag} 必须在仓库目录以外`)
  return abs
}

export function parse(argv) {
  const text = { type: 'string' }
  const flag = { type: 'boolean' }
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      ref: text, node: text, suite: text, 'render-slots': text, 'node-floor': text, 'node-latest': text,
      'docker-host': text, colima: flag, cpus: text, memory: text, disk: text, 'rebuild-image': flag,
      logs: text, repo: text, 'work-dir': text, 'dry-run': flag, json: flag, help: { type: 'boolean', short: 'h' },
    },
  })
  if (v.help) return { help: true }
  for (const [k, val] of Object.entries(v)) if (typeof val === 'string' && !val.trim()) throw new Error(`--${k} 的值是空的`)
  const intArg = (name, fallback, min, max) => {
    const n = Number(v[name] ?? fallback)
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name} 必须是 ${min} 到 ${max} 的整数`)
    return n
  }
  if (v.suite || v['render-slots'] || v['node-floor'] || positionals.length) {
    throw new Error('公开树仅构建，不支持 --suite、--render-slots、--node-floor 或测试文件参数')
  }
  if (v.node && v.node !== '22') throw new Error('--node 只支持 22')
  const repo = realpathSync(v.repo ?? REPO_ROOT)
  const workDir = realpathSync(v['work-dir'] ?? tmpdir())
  if (!statSync(workDir).isDirectory()) throw new Error('--work-dir 必须是已存在的目录')
  assertOutsideRepo(workDir, repo, '--work-dir')
  const logsDir = v.logs ? assertOutsideRepo(v.logs, repo, '--logs') : ''
  const nodeLatest = v['node-latest'] ?? DEFAULT_NODE_LATEST
  if (!/^22\.\d+\.\d+$/.test(nodeLatest)) throw new Error('--node-latest 必须是 22.y.z 版本号')
  return {
    ref: v.ref ?? 'HEAD',
    nodeLatest,
    dockerHost: v['docker-host'] ?? '',
    colima: Boolean(v.colima),
    cpus: intArg('cpus', 4, 1, 32),
    memory: intArg('memory', 6, 2, 64),
    disk: intArg('disk', 25, 10, 200),
    rebuildImage: Boolean(v['rebuild-image']),
    logsDir,
    repo,
    workDir,
    dryRun: Boolean(v['dry-run']),
    json: Boolean(v.json),
  }
}

function run(command, args, { env = process.env, cwd, logFile, streamToStderr = false, signal } = {}) {
  return new Promise((done, fail) => {
    if (signal?.aborted) return fail(Object.assign(new Error('interrupted'), { code: 'interrupted' }))
    const child = spawn(command, args, { env, cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const outStream = logFile ? createWriteStream(logFile) : null
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk
      outStream?.write(chunk)
      if (streamToStderr) process.stderr.write(chunk)
    })
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr += chunk
      outStream?.write(chunk)
      if (streamToStderr) process.stderr.write(chunk)
    })
    const onAbort = () => { try { if (child.pid) process.kill(-child.pid, 'SIGTERM') } catch {} }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', err => {
      signal?.removeEventListener('abort', onAbort)
      outStream?.end()
      fail(Object.assign(new Error(`无法运行 ${command}：${err.message}`), { code: 'program-missing', exit: 2 }))
    })
    child.on('close', (code, sig) => {
      signal?.removeEventListener('abort', onAbort)
      outStream?.end()
      done({ code: code ?? (sig ? 1 : 0), signal: sig, stdout, stderr })
    })
  })
}

const tail = (text, n = 25) => String(text || '').trim().split('\n').slice(-n).join('\n')

const GIT_ENV_VARS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_SUPER_PREFIX',
]

function cleanEnv(extra = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extra }
  for (const name of GIT_ENV_VARS) delete env[name]
  for (const k of Object.keys(env)) {
    if (/^(?:CLAUDE|ANTHROPIC)|^CODEX_PATH$|^PRIVACY_DENYLIST$/.test(k)) delete env[k]
  }
  return env
}

function assertSafeLogTarget(dest) {
  try {
    const st = lstatSync(dest)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw Object.assign(new Error(`日志目标路径不是普通文件（拒绝跟随符号链接）：${dest}`), { code: 'unsafe-log-target', exit: 2 })
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
}

function publishLogFile(srcFile, realLogsDir, fileName) {
  const dest = join(realLogsDir, fileName)
  assertSafeLogTarget(dest)
  const tmp = join(realLogsDir, `.${fileName}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  const content = readFileSync(srcFile)
  try {
    writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 })
    assertSafeLogTarget(dest)
    renameSync(tmp, dest)
  } catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
  return dest
}

export async function runLinuxPreflight(o, { log = () => {}, signal = new AbortController().signal } = {}) {
  const work = makeRegisteredTemp('ic-linux-preflight-', { base: o.workDir, worktree: o.repo })
  let colimaHome = ''
  let colimaProfile = ''
  const activeContainers = new Set()
  const gitEnv = cleanEnv()
  let dockerEnv = cleanEnv(o.dockerHost ? { DOCKER_HOST: o.dockerHost } : {})
  const report = {
    ok: false, dryRun: o.dryRun, ref: o.ref, source: '', filesSha256: '',
    ubuntu: '', image: '', nodes: [], mode: 'build',
    logsDir: '', runs: [],
  }

  const git = (cwd, args) => run('git', ['-C', cwd, ...args], { env: gitEnv, signal })
  const gitOut = async (cwd, args) => {
    const r = await git(cwd, args)
    if (r.code !== 0) throw Object.assign(new Error(`git ${args[0]} 失败（${r.code}）：${tail(r.stderr)}`), { exit: 1 })
    return r.stdout.trim()
  }

  try {
    report.source = await gitOut(o.repo, ['rev-parse', '--verify', '--end-of-options', `${o.ref}^{commit}`])
    const ciYaml = await gitOut(o.repo, ['show', `${report.source}:${CI_WORKFLOW}`])
    const ci = parseCiBuild(ciYaml)
    report.ubuntu = ci.ubuntu
    report.nodes = [ci.node]

    // Export using the commit's own exporter in a scrubbed child process so inherited GIT_* env vars
    // (GIT_DIR, GIT_INDEX_FILE, GIT_WORK_TREE, ...) can never mutate the source repo's HEAD or index.
    const exporterFile = join(work, 'exporter.mjs')
    writeFileSync(exporterFile, await gitOut(o.repo, ['show', `${report.source}:${EXPORTER}`]))
    const treeDir = join(work, 'tree')
    const exportedRun = await run(
      process.execPath,
      [exporterFile, treeDir, '--repo', o.repo, '--ref', report.source, '--json'],
      { env: gitEnv, signal },
    )
    if (exportedRun.code !== 0) {
      throw Object.assign(new Error(`导出公开树失败（${exportedRun.code}）：${tail(exportedRun.stderr || exportedRun.stdout)}`), { exit: 1 })
    }
    let manifest = null
    try { manifest = JSON.parse(exportedRun.stdout) } catch {}
    if (!manifest || !/^[0-9a-f]{64}$/.test(String(manifest.filesSha256 || ''))) {
      throw Object.assign(new Error('导出公开树未返回有效的 filesSha256'), { exit: 1 })
    }
    report.filesSha256 = manifest.filesSha256

    await gitOut(treeDir, ['init', '-q', '--template=', '-b', 'main'])
    await gitOut(treeDir, ['add', '-A', '-f'])
    await gitOut(treeDir, ['-c', 'user.email=dev@invalid', '-c', 'user.name=dev', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', `public baseline (${report.source.slice(0, 12)})`])
    const verifiedRun = await run(
      process.execPath,
      [exporterFile, '--verify', treeDir, '--repo', o.repo],
      { env: gitEnv, signal },
    )
    if (verifiedRun.code !== 0) {
      const problems = verifiedRun.stdout.split('\n').filter(l => l.startsWith('PROBLEM\t')).map(l => l.slice('PROBLEM\t'.length))
      throw Object.assign(new Error(`公开树双向核对失败：${problems.length ? problems.slice(0, 5).join('；') : tail(verifiedRun.stderr || verifiedRun.stdout)}`), { exit: 1 })
    }

    const dockerfile = buildDockerfile({ ubuntu: ci.ubuntu, nodeLatest: o.nodeLatest })
    const image = imageTagFor(dockerfile)
    report.image = image
    report.logsDir = o.logsDir || join(o.workDir, 'ic-public-tree-linux-logs', report.source.slice(0, 12))
    assertOutsideRepo(report.logsDir, o.repo, '--logs')

    if (o.dryRun) {
      report.ok = true
      return report
    }

    mkdirSync(report.logsDir, { recursive: true })
    const realLogsDir = realpathSync(report.logsDir)
    if (realLogsDir === o.repo || realLogsDir.startsWith(`${o.repo}${sep}`)) {
      throw Object.assign(new Error('--logs 真实路径落在仓库目录以内，已拒绝写入'), { code: 'invalid-logs-dir', exit: 2 })
    }
    report.logsDir = realLogsDir
    for (const nodeVer of report.nodes) assertSafeLogTarget(join(realLogsDir, `node-${nodeVer}.log`))

    const bundlePath = join(work, 'public-tree.bundle')
    await gitOut(treeDir, ['bundle', 'create', bundlePath, 'HEAD', 'main'])
    const scriptPath = join(work, 'run-ci.sh')
    writeFileSync(scriptPath, buildContainerScript(), { mode: 0o755 })

    // Ensure Docker daemon is reachable; optionally start an isolated short-path Colima profile.
    const dockerCheck = await run('docker', ['info', '--format', '{{.ServerVersion}}'], { env: dockerEnv, signal })
    if (dockerCheck.code !== 0) {
      if (!o.colima) {
        throw Object.assign(
          new Error(`无法连接 Docker daemon（请先启动 Docker/Colima，或加 --colima 自动启停隔离实例）：${tail(dockerCheck.stderr, 5)}`),
          { exit: 2 },
        )
      }
      // Short path under /private/tmp (or /tmp) to stay well below Lima's 104-byte Unix socket limit.
      const shortBase = existsSync('/private/tmp') ? '/private/tmp' : '/tmp'
      colimaProfile = `icci${process.pid}`
      colimaHome = makeRegisteredTemp('ic-ci-', { base: shortBase, worktree: o.repo })
      mkdirSync(join(colimaHome, 'cache'), { recursive: true })
      const colimaEnv = cleanEnv({ COLIMA_HOME: colimaHome, XDG_CACHE_HOME: join(colimaHome, 'cache') })
      log(`启动隔离 Colima 实例 ${colimaProfile}（${o.cpus}c/${o.memory}G，--ssh-config=false）`)
      const started = await run('colima', [
        'start', colimaProfile, '--runtime', 'docker', '--cpus', String(o.cpus), '--memory', String(o.memory),
        '--disk', String(o.disk), '--vm-type', 'vz', '--mount', 'none', '--ssh-config=false', '--activate=false',
      ], { env: colimaEnv, signal })
      if (started.code !== 0) throw Object.assign(new Error(`colima start 失败：${tail(started.stderr, 10)}`), { exit: 2 })
      dockerEnv = cleanEnv({ DOCKER_HOST: `unix://${join(colimaHome, colimaProfile, 'docker.sock')}` })
      const ready = await run('docker', ['info', '--format', '{{.ServerVersion}}'], { env: dockerEnv, signal })
      if (ready.code !== 0) throw Object.assign(new Error(`隔离 Colima Docker 不可用：${tail(ready.stderr, 5)}`), { exit: 2 })
    }

    // Build image only when absent or --rebuild-image is given.
    const inspect = o.rebuildImage ? { code: 1 } : await run('docker', ['image', 'inspect', image], { env: dockerEnv, signal })
    if (inspect.code !== 0) {
      const dockerDir = join(work, 'docker')
      mkdirSync(dockerDir, { recursive: true })
      writeFileSync(join(dockerDir, 'Dockerfile'), dockerfile)
      log(`构建 Linux CI 镜像 ${image}（ubuntu:${ci.ubuntu} + Node ${o.nodeLatest}）`)
      const built = await run('docker', ['build', '-t', image, dockerDir], { env: dockerEnv, signal })
      if (built.code !== 0) throw Object.assign(new Error(`docker build 失败：${tail(built.stderr || built.stdout, 20)}`), { exit: 1 })
    } else {
      log(`复用已缓存的 Linux CI 镜像 ${image}`)
    }

    let allPassed = true
    for (const nodeVer of report.nodes) {
      const cname = `ic-linux-preflight-${process.pid}-${randomBytes(6).toString('hex')}-${nodeVer}`
      const logFile = join(work, `node-${nodeVer}.log`)
      log(`构建 Linux 公开树（Node ${nodeVer}）`)
      const t0 = performance.now()
      const created = await run('docker', [
        'create', '--init', '--name', cname, image, 'bash', '/work/run.sh',
      ], { env: dockerEnv, signal })
      if (created.code !== 0) throw Object.assign(new Error(`docker create 失败：${tail(created.stderr, 10)}`), { exit: 1 })
      const cid = created.stdout.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean).at(-1) || ''
      if (!/^[0-9a-fA-F]{12,64}$/.test(cid)) {
        throw Object.assign(new Error(`docker create 未返回有效容器 ID：${tail(created.stdout || created.stderr, 5)}`), { exit: 1 })
      }
      activeContainers.add(cid)
      try {
        for (const [src, dst] of [[scriptPath, `${cid}:/work/run.sh`], [bundlePath, `${cid}:/work/public-tree.bundle`]]) {
          const cp = await run('docker', ['cp', src, dst], { env: dockerEnv, signal })
          if (cp.code !== 0) throw Object.assign(new Error(`docker cp 失败：${tail(cp.stderr, 10)}`), { exit: 1 })
        }
        const res = await run('docker', ['start', '-a', cid], { env: dockerEnv, logFile, signal })
        const seconds = Math.round((performance.now() - t0) / 100) / 10
        const finalLog = publishLogFile(logFile, realLogsDir, `node-${nodeVer}.log`)
        const summaryLines = readFileSync(logFile, 'utf8').split('\n').filter(l => l.startsWith('=== STEP:'))
        const entry = { node: nodeVer, exitCode: res.code, seconds, log: finalLog, summary: summaryLines.slice(-15) }
        report.runs.push(entry)
        log(`Node ${nodeVer} 结束：exit=${res.code}（${seconds}s），日志：${finalLog}`)
        if (res.code !== 0) allPassed = false
      } finally {
        await run('docker', ['rm', '-f', cid], { env: dockerEnv }).catch(() => {})
        activeContainers.delete(cid)
      }
    }
    report.ok = allPassed
    if (!allPassed) report.error = { code: 'linux-build-failed', message: `Linux 公开树预检未通过，详见 ${report.logsDir}` }
    return report
  } catch (err) {
    report.ok = false
    report.error = { code: err.code || 'failed', message: String(err?.message || err), exit: err.exit || 1 }
    return report
  } finally {
    for (const cname of activeContainers) {
      await run('docker', ['rm', '-f', cname], { env: dockerEnv }).catch(() => {})
    }
    if (colimaProfile && colimaHome) {
      const colimaEnv = cleanEnv({ COLIMA_HOME: colimaHome, XDG_CACHE_HOME: join(colimaHome, 'cache') })
      await run('colima', ['delete', '-p', colimaProfile, '-f'], { env: colimaEnv }).catch(() => {})
      rmSync(colimaHome, { recursive: true, force: true, maxRetries: 3 })
      unregisterTemp(colimaHome)
    }
    rmSync(work, { recursive: true, force: true, maxRetries: 3 })
    unregisterTemp(work)
  }
}

export function formatSummary(r) {
  const lines = [
    r.ok ? (r.dryRun ? 'Linux 公开树预检计划就绪（dry-run）' : 'Linux 公开树预检全部通过') : `Linux 公开树预检失败：${r.error?.message || '未知错误'}`,
    r.source && `  来源提交   ${r.source}`,
    r.filesSha256 && `  公开树指纹 ${r.filesSha256}`,
    r.image && `  容器镜像   ${r.image} (ubuntu:${r.ubuntu})`,
    r.nodes.length && `  Node 版本  ${r.nodes.join(', ')}`,
    '  范围       入口语法检查与前端构建',
    r.logsDir && `  日志目录   ${r.logsDir}`,
  ].filter(Boolean)
  for (const item of r.runs) {
    lines.push(`  [Node ${item.node}] exit=${item.exitCode} (${item.seconds}s) -> ${item.log}`)
    for (const s of item.summary.slice(-5)) lines.push(`    ${s}`)
  }
  return lines.join('\n')
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  let options
  try {
    options = parse(process.argv.slice(2))
  } catch (err) {
    console.error(`${err.message}\n\n${USAGE}`)
    process.exitCode = 2
  }
  if (options?.help) console.log(USAGE)
  else if (options) {
    const stop = new AbortController()
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, () => stop.abort())
    const report = await runLinuxPreflight(options, { log: msg => console.error(`[linux-preflight] ${msg}`), signal: stop.signal })
    console.log(options.json ? JSON.stringify(report, null, 2) : formatSummary(report))
    process.exitCode = report.ok ? 0 : (report.error?.exit || 1)
  }
}
