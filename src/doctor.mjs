// Read-only environment diagnostics (`node main.mjs --doctor [--json]`).
// Zero third-party dependencies, strictly read-only:
//   - never writes to ~/.hermes or ~/.hermes-web-ui/plugins/**
//   - never creates dataDir/workspace directories
//   - never downloads or runs npx packages; checks CLI availability on PATH only
import { existsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KERNEL_HOME,
  STUDIO_PLUGINS_ROOT,
  isInsideStudioPlugins,
} from './config.mjs'
import { windowsLaunchCommand } from './harness/detect-specs.mjs'
import { findExecutable } from './harness/cli-process.mjs'
import { resolveAcpManifest } from './harness/acp/adapter.mjs'
import { resolveHarnessLaunch } from './harness/launch-resolver.mjs'
import { HARNESSES_DIR, createHarnessRegistry, engineOf, protocolOf } from './harness/registry.mjs'
import { VERSION } from './shared/version.mjs'
import { BRAND_NAME } from './shared/brand.mjs'
import { REPO_ROOT, checkWebDistFreshness } from '../scripts/ensure-web-dist.mjs'

export const DEFAULT_WEB_DIST_DIR = resolve(fileURLToPath(new URL('../web/dist/', import.meta.url)))
export const REQUIRED_WEB_BUNDLE_FILES = Object.freeze(['index.html', 'app.js', 'app.css'])

const MIN_NODE = Object.freeze({ major: 22, minor: 13, patch: 0, label: '22.13.0' })
const SILENT_LOG = Object.freeze({ info() {}, warn() {}, error() {}, debug() {} })

function parseNodeVersion(raw) {
  const m = String(raw || '').replace(/^v/, '').match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) }
}

function isNodeSupported(ver) {
  if (!ver) return false
  if (ver.major !== MIN_NODE.major) return ver.major > MIN_NODE.major
  if (ver.minor !== MIN_NODE.minor) return ver.minor > MIN_NODE.minor
  return ver.patch >= MIN_NODE.patch
}

export { findExecutable }

function checkNode(nodeVersion) {
  const parsed = parseNodeVersion(nodeVersion)
  const ok = isNodeSupported(parsed)
  return {
    id: 'node',
    title: 'Node.js 运行时版本',
    status: ok ? 'pass' : 'fail',
    required: true,
    summary: ok
      ? `v${String(nodeVersion).replace(/^v/, '')}（满足 >= ${MIN_NODE.label}，原生支持 node:sqlite）`
      : `当前为 ${String(nodeVersion || 'unknown')}，需要 Node >= ${MIN_NODE.label}（免 flag 使用 node:sqlite）`,
    details: { current: String(nodeVersion || ''), minimum: MIN_NODE.label },
    fix: ok
      ? null
      : '升级 Node.js 至 >= 22.13.0（例如 `nvm install 22 && nvm use 22`，仓根目录 .nvmrc 已声明所需版本），再重跑 `npm run doctor`。',
  }
}

/**
 * Read-only verification of the frontend artifacts (#92: built, not committed): missing/empty = fail; present but
 * older than the frontend sources under `sourceRoot` = warn. `sourceRoot` defaults to this repo only for the default
 * web/dist; a custom webDistDir without a sourceRoot gets no staleness check (nothing to compare against).
 */
export function checkWebBundle(webDistDir = DEFAULT_WEB_DIST_DIR, { sourceRoot } = {}) {
  const dir = resolve(String(webDistDir || DEFAULT_WEB_DIST_DIR))
  const srcRoot = sourceRoot || (dir === DEFAULT_WEB_DIST_DIR ? REPO_ROOT : null)
  if (!existsSync(dir)) {
    return {
      id: 'web-bundle',
      title: '前端构建产物 (web/dist)',
      status: 'fail',
      required: true,
      summary: `前端构建产物目录不存在：${dir}`,
      details: { webDistDir: dir, exists: false, missing: [...REQUIRED_WEB_BUNDLE_FILES], empty: [] },
      fix: '运行 `npm run build:web` 构建前端产物后重跑 `npm run doctor`。',
    }
  }

  let dirStat
  try {
    dirStat = statSync(dir)
  } catch (err) {
    return {
      id: 'web-bundle',
      title: '前端构建产物 (web/dist)',
      status: 'fail',
      required: true,
      summary: `无法读取前端产物目录 ${dir}：${String(err?.message || err)}`,
      details: { webDistDir: dir },
      fix: '检查目录权限或重新运行 `npm run build:web`。',
    }
  }

  if (!dirStat.isDirectory()) {
    return {
      id: 'web-bundle',
      title: '前端构建产物 (web/dist)',
      status: 'fail',
      required: true,
      summary: `前端产物路径不是目录：${dir}`,
      details: { webDistDir: dir, isDirectory: false },
      fix: '移除异常文件并运行 `npm run build:web` 重新生成 web/dist/。',
    }
  }

  const missing = []
  const empty = []
  const sizes = {}
  for (const name of REQUIRED_WEB_BUNDLE_FILES) {
    const filePath = join(dir, name)
    if (!existsSync(filePath)) {
      missing.push(name)
      continue
    }
    try {
      const st = statSync(filePath)
      if (!st.isFile()) {
        missing.push(name)
      } else if (st.size <= 0) {
        empty.push(name)
        sizes[name] = 0
      } else {
        sizes[name] = st.size
      }
    } catch {
      missing.push(name)
    }
  }

  if (missing.length > 0 || empty.length > 0) {
    const problems = []
    if (missing.length) problems.push(`缺失：${missing.join(', ')}`)
    if (empty.length) problems.push(`空文件：${empty.join(', ')}`)
    return {
      id: 'web-bundle',
      title: '前端构建产物 (web/dist)',
      status: 'fail',
      required: true,
      summary: `前端构建产物不完整（${problems.join('；')}）`,
      details: { webDistDir: dir, missing, empty, sizes },
      fix: '运行 `npm run build:web` 重新构建 web/dist/{index.html,app.js,app.css} 后重跑 `npm run doctor`。',
    }
  }

  const summarySizes = REQUIRED_WEB_BUNDLE_FILES.map(f => `${f} (${sizes[f]} B)`).join(', ')
  if (srcRoot) {
    const fresh = checkWebDistFreshness({ repoRoot: srcRoot, distDir: dir })
    if (fresh.status === 'stale') {
      const shown = fresh.newerSources.slice(0, 3).join(', ')
      const more = fresh.newerSources.length > 3 ? ` 等 ${fresh.newerSources.length} 个文件` : ''
      return {
        id: 'web-bundle',
        title: '前端构建产物 (web/dist)',
        status: 'warn',
        required: true,
        summary: `前端产物落后于源码（${shown}${more} 比产物新）；运行 \`npm run build:web\` 或重启内核自动重建`,
        details: { webDistDir: dir, files: [...REQUIRED_WEB_BUNDLE_FILES], sizes, stale: true, newerSources: fresh.newerSources, newestSource: fresh.newestSource, oldestArtifact: fresh.oldestArtifact },
        fix: '运行 `npm run build:web` 重建 web/dist/（或直接重启内核，启动前会自动重建），再重跑 `npm run doctor`。',
      }
    }
  }
  return {
    id: 'web-bundle',
    title: '前端构建产物 (web/dist)',
    status: 'pass',
    required: true,
    summary: `已就绪：${summarySizes}`,
    details: { webDistDir: dir, files: [...REQUIRED_WEB_BUNDLE_FILES], sizes },
    fix: null,
  }
}

function checkDataDir(dataDir, studioPluginsRoot) {
  if (isInsideStudioPlugins(dataDir, studioPluginsRoot)) {
    return {
      id: 'data-dir',
      title: '数据目录隔离护栏',
      status: 'fail',
      required: true,
      summary: `dataDir 落在受保护的生产插件目录内（${studioPluginsRoot}），禁止写入`,
      details: { dataDir, studioPluginsRoot, insideStudio: true },
      fix: `改用独立数据目录（默认 ~/.infinite-code/data）：\n  export INFINITE_CODE_DATA_DIR="$HOME/.infinite-code/data"\n  # 如需迁移或调试已有数据库，请先复制到独立数据目录（infinite-code.sqlite*）而非指向生产目录`,
    }
  }

  const exists = existsSync(dataDir)
  if (exists && !statSync(dataDir).isDirectory()) {
    return {
      id: 'data-dir',
      title: '数据目录隔离护栏',
      status: 'fail',
      required: true,
      summary: `dataDir 路径已存在但不是目录：${dataDir}`,
      details: { dataDir, exists: true, isDirectory: false, insideStudio: false },
      fix: `改用空目录路径：\`export INFINITE_CODE_DATA_DIR="$HOME/.infinite-code/data"\``,
    }
  }

  return {
    id: 'data-dir',
    title: '数据目录隔离护栏',
    status: 'pass',
    required: true,
    summary: `${dataDir}（独立数据目录，${exists ? '已存在' : '尚未创建，首次启动时自动建立'}；数据库文件名 infinite-code.sqlite）`,
    details: { dataDir, exists, insideStudio: false, studioPluginsRoot },
    fix: null,
  }
}

function hintForHarness(manifest, command, available, platform) {
  const npxPkg = manifest.distribution?.npx?.package || null
  const uvxPkg = manifest.distribution?.uvx?.package || null
  if (!available) {
    if (manifest.id === 'hermes-acp') {
      return `安装 Hermes CLI 或指定可执行路径：export INFINITE_CODE_HERMES_BIN=/path/to/hermes`
    }
    if (npxPkg) {
      return `需要 PATH 中存在 npx（随 Node.js/npm 安装）以按需拉起 ${npxPkg}`
    }
    if (uvxPkg) {
      return `安装 uv（提供 uvx）以按需拉起 ${uvxPkg}`
    }
    return `确认命令 \`${command}\` 已安装并位于 PATH 中`
  }
  if (manifest.id === 'dsh-acp' && command !== 'npx') return '使用本机 dsh --profile acp，运行 dsh 可登录账号'
  if (manifest.id === 'codex-acp' && npxPkg) {
    return `首次使用建议先暖缓存：npx -y ${npxPkg} --version（认证见 docs/archive/04-oss-alignment.md §4.6）`
  }
  if (manifest.id === 'claude-acp' && npxPkg) {
    return `首次使用建议先暖缓存：npx -y ${npxPkg} <${platform === 'win32' ? 'NUL' : '/dev/null'}（认证见 docs/archive/04-oss-alignment.md §4.6）`
  }
  if (npxPkg) {
    return `通过 npx 按需拉起 ${npxPkg}`
  }
  return `可执行文件就绪`
}

function checkHarnesses({ harnessesDir, selectedHarness, env, platform, which }) {
  let registry
  try {
    registry = createHarnessRegistry({ dir: harnessesDir, log: SILENT_LOG })
  } catch (err) {
    const msg = String(err?.message || err)
    return {
      hermesCommand: String(env.INFINITE_CODE_HERMES_BIN || 'hermes'),
      checks: [
        {
          id: 'harness-registry',
          title: 'Harness 注册表',
          status: 'fail',
          required: true,
          summary: `注册表扫描失败：${msg}`,
          details: { harnessesDir },
          fix: `检查 ${harnessesDir} 下的 harness.json，消除重复 id 或重复 engine 后重跑 \`npm run doctor\`。`,
        },
        {
          id: 'harness-cli',
          title: 'Harness CLI / npx 可用性',
          status: 'fail',
          required: true,
          summary: '因注册表扫描失败跳过 CLI 校验',
          details: { harnesses: [] },
          fix: '先修复上方 Harness 注册表错误。',
        },
      ],
    }
  }

  const manifests = registry.list()
  const skipped = registry.skipped()
  const defaultManifest = registry.get(selectedHarness) || registry.byEngine(selectedHarness)
  const hermesManifest = registry.get('hermes-acp')
  const hermesCommand = String(env.INFINITE_CODE_HERMES_BIN || hermesManifest?.launch?.command || 'hermes')

  let registryCheck
  if (manifests.length === 0) {
    registryCheck = {
      id: 'harness-registry',
      title: 'Harness 注册表',
      status: 'fail',
      required: true,
      summary: `未发现任何有效 harness.json（目录：${harnessesDir}，跳过 ${skipped.length} 项）`,
      details: { harnessesDir, registered: [], skipped },
      fix: `确认 ${harnessesDir} 下至少存在一份合法的 */harness.json（字段规格见 docs/archive/04-oss-alignment.md §4.2）。`,
    }
  } else if (!defaultManifest) {
    const availableIds = manifests.map(m => `${m.id}(${engineOf(m)})`).join(', ')
    registryCheck = {
      id: 'harness-registry',
      title: 'Harness 注册表',
      status: 'fail',
      required: true,
      summary: `默认 harness "${selectedHarness}" 未注册（已注册：${availableIds}）`,
      details: {
        harnessesDir,
        selectedHarness,
        registered: manifests.map(m => ({ id: m.id, engine: engineOf(m), version: m.version })),
        skipped,
      },
      fix: `切换为已注册的 harness id 或引擎名：\n  export INFINITE_CODE_HARNESS=${manifests[0].id}  # 可选：${manifests.map(m => m.id).join(' | ')}`,
    }
  } else if (skipped.length > 0) {
    registryCheck = {
      id: 'harness-registry',
      title: 'Harness 注册表',
      status: 'warn',
      required: false,
      summary: `已注册 ${manifests.length} 个（默认 ${defaultManifest.id}/${engineOf(defaultManifest)}），但跳过 ${skipped.length} 份无效 manifest`,
      details: {
        harnessesDir,
        selectedHarness,
        defaultHarness: defaultManifest.id,
        defaultEngine: engineOf(defaultManifest),
        registered: manifests.map(m => ({ id: m.id, engine: engineOf(m), version: m.version })),
        skipped,
      },
      fix: `检查被跳过的 harness.json：${skipped.map(s => `${s.dir}(${s.field || 'manifest'}: ${s.error})`).join('；')}`,
    }
  } else {
    registryCheck = {
      id: 'harness-registry',
      title: 'Harness 注册表',
      status: 'pass',
      required: true,
      summary: `已注册 ${manifests.length} 个：${manifests.map(m => `${m.id}(${engineOf(m)})`).join(', ')}；默认=${defaultManifest.id}(${engineOf(defaultManifest)})`,
      details: {
        harnessesDir,
        selectedHarness,
        defaultHarness: defaultManifest.id,
        defaultEngine: engineOf(defaultManifest),
        registered: manifests.map(m => ({ id: m.id, engine: engineOf(m), version: m.version })),
        skipped: [],
      },
      fix: null,
    }
  }

  const cliRows = manifests.map(m => {
    let command = null
    let resolveError = null
    // #229 What the adapter launches on this host (harness/launch-resolver.mjs): a local CLI in place of the npx/uvx
    // pin of a manifest that names it, and the local CLI handed to an ACP wrapper (companion).
    let followed = null
    try { followed = resolveHarnessLaunch(m, { env, platform }) } catch {}
    if (m.id === 'hermes-acp') {
      command = hermesCommand
    } else {
      try {
        command = protocolOf(m) === 'acp' ? resolveAcpManifest(m).command : m.launch.command
        if (!m.launch && followed?.source === 'local' && followed.found) command = followed.command
      } catch (err) {
        resolveError = String(err?.message || err)
      }
    }
    const resolvedPath = command ? which(windowsLaunchCommand(m, command, env, platform), env, platform) : null
    const available = Boolean(resolvedPath)
    return {
      id: m.id,
      engine: engineOf(m),
      command: command || '(unresolved)',
      package: m.distribution?.npx?.package || m.distribution?.uvx?.package || null,
      available,
      resolvedPath,
      isDefault: defaultManifest?.id === m.id,
      protocol: protocolOf(m),
      follow: followed ? {
        enabled: followed.follow, source: followed.source,
        companion: followed.companion ? { env: followed.companion.env, path: followed.companion.path, explicit: followed.companion.explicit } : null,
      } : null,
      resolveError,
      hint: resolveError ? `manifest 启动方式不可解析：${resolveError}` : hintForHarness(m, command, available, platform),
    }
  })

  const defaultRow = cliRows.find(r => r.isDefault)
  // #65: an optional stream-json CLI (cursor-agent, agy, qodercli, amp, zcode) is a proprietary binary the user installs
  // on purpose; the kernel never fetches it (unlike the pinned npx ACP adapters). Not having it is the normal state, so it
  // is listed in the summary but does not raise WARN. A missing DEFAULT harness still fails, whatever its protocol.
  const missingOptional = cliRows.filter(r => !r.isDefault && !r.available && r.protocol !== 'stream-json')
  const optInMissing = cliRows.filter(r => !r.isDefault && !r.available && r.protocol === 'stream-json')
  const optInNote = optInMissing.length ? `；可选 stream-json CLI 未安装（按需自行安装，不计告警）：${optInMissing.map(r => `${r.id}(${r.command})`).join(', ')}` : ''
  let cliCheck
  if (defaultRow && !defaultRow.available) {
    cliCheck = {
      id: 'harness-cli',
      title: 'Harness CLI / npx 可用性',
      status: 'fail',
      required: true,
      summary: `默认 harness ${defaultRow.id} 所需命令 \`${defaultRow.command}\` 不在 PATH 中`,
      details: { harnesses: cliRows },
      fix: defaultRow.hint,
    }
  } else if (missingOptional.length > 0) {
    cliCheck = {
      id: 'harness-cli',
      title: 'Harness CLI / npx 可用性',
      status: 'warn',
      required: false,
      summary: `默认 harness 可用；以下可选 harness 缺少启动命令：${missingOptional.map(r => `${r.id}(${r.command})`).join(', ')}${optInNote}`,
      details: { harnesses: cliRows },
      fix: missingOptional.map(r => `[${r.id}] ${r.hint}`).join('\n'),
    }
  } else {
    cliCheck = {
      id: 'harness-cli',
      title: 'Harness CLI / npx 可用性',
      status: 'pass',
      required: false,
      summary: (cliRows.filter(r => r.available).map(r => `${r.id}→${r.command}(可用)`).join('，') || '无已注册 harness') + optInNote,
      details: { harnesses: cliRows },
      fix: null,
    }
  }

  return { hermesCommand, checks: [registryCheck, cliCheck] }
}

/**
 * Run all read-only environment checks.
 * @param {object} [opts]
 * @returns {Promise<{ ok: boolean, exitCode: number, version: string, checkedAt: string, readOnly: true, config: object, summary: object, checks: object[] }>}
 */
export async function runDoctor({
  nodeVersion = process.versions.node,
  webDistDir = DEFAULT_WEB_DIST_DIR,
  webSourceRoot,
  dataDir,
  workspace,
  harness,
  harnessesDir = HARNESSES_DIR,
  studioPluginsRoot = STUDIO_PLUGINS_ROOT,
  env = process.env,
  platform = process.platform,
  which = findExecutable,
} = {}) {
  const kernelHome = String(env.INFINITE_CODE_HOME || KERNEL_HOME)
  const resolvedDataDir = resolve(String(dataDir || env.INFINITE_CODE_DATA_DIR || join(kernelHome, 'data')))
  const resolvedWebDistDir = resolve(String(webDistDir || DEFAULT_WEB_DIST_DIR))
  const resolvedWorkspace = resolve(String(workspace || env.INFINITE_CODE_WORKSPACE || join(kernelHome, 'workspace')))
  const selectedHarness = String(harness || env.INFINITE_CODE_HARNESS || 'hermes-acp')

  const checks = []
  checks.push(checkNode(nodeVersion))
  checks.push(checkWebBundle(resolvedWebDistDir, { sourceRoot: webSourceRoot }))
  checks.push(checkDataDir(resolvedDataDir, studioPluginsRoot))

  const harnessResult = checkHarnesses({
    harnessesDir,
    selectedHarness,
    env,
    platform,
    which,
  })
  checks.push(...harnessResult.checks)

  const summary = {
    pass: checks.filter(c => c.status === 'pass').length,
    warn: checks.filter(c => c.status === 'warn').length,
    fail: checks.filter(c => c.status === 'fail').length,
    total: checks.length,
  }
  const ok = summary.fail === 0

  return {
    ok,
    exitCode: ok ? 0 : 1,
    version: VERSION,
    checkedAt: new Date().toISOString(),
    readOnly: true,
    config: {
      webDistDir: resolvedWebDistDir,
      dataDir: resolvedDataDir,
      workspace: resolvedWorkspace,
      harness: selectedHarness,
    },
    summary,
    checks,
  }
}

const BADGE = Object.freeze({ pass: 'PASS', warn: 'WARN', fail: 'FAIL' })

/** Render a human-readable terminal report from runDoctor(). */
export function formatDoctorReport(report) {
  const lines = [
    `${BRAND_NAME} v${report.version} 环境诊断（只读模式，不写入任何配置或数据目录）`,
    `  webDistDir: ${report.config.webDistDir}`,
    `  dataDir   : ${report.config.dataDir}`,
    `  harness   : ${report.config.harness}`,
    '',
  ]

  for (const c of report.checks) {
    lines.push(`[${BADGE[c.status] || c.status.toUpperCase()}] ${c.title} (${c.id})`)
    lines.push(`       ${c.summary}`)
    if (c.id === 'harness-cli' && Array.isArray(c.details?.harnesses)) {
      for (const h of c.details.harnesses) {
        const mark = h.available ? 'OK' : 'MISSING'
        const def = h.isDefault ? ' [默认]' : ''
        const pkg = h.package ? ` (${h.package})` : ''
        lines.push(`       - ${h.id} [${h.engine}]${def}: ${h.command} -> ${mark}${pkg}`)
        if (h.hint) lines.push(`         提示: ${h.hint}`)
      }
    }
    if (c.fix) {
      lines.push('       修复建议:')
      for (const fl of String(c.fix).split('\n')) {
        lines.push(`         ${fl}`)
      }
    }
  }

  lines.push('')
  const verdict = report.ok ? 'PASS' : 'FAIL'
  lines.push(
    `汇总: ${verdict} (${report.summary.pass} pass, ${report.summary.warn} warn, ${report.summary.fail} fail / ${report.summary.total} checks)`
  )
  if (!report.ok) {
    lines.push('请按上方「修复建议」处理失败项后，重新运行 `npm run doctor`（或 `node main.mjs --doctor --json`）。')
  }
  return lines.join('\n')
}
