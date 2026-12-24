// #242 Declarative update sources, official update commands, version comparison, and install-origin safety
// classification for all registered harnesses. Zero third-party dependencies.
//
// Core safety rules:
//   • Never run sudo or change system permissions.
//   • Only enable kernel-driven one-click update (`canUpdate: true`) when the actual resolved binary belongs to a
//     safe, writable, non-interactive official update path:
//       - npm global package matching the harness's official npm package (updates in the exact inferred npm prefix),
//       - whitelisted official non-interactive CLI self-updater on a user-writable native installation
//         (`claude update`, `kimi upgrade --yes`).
//   • Native installers unsuitable for kernel execution (hermes, antigravity, devin, cursor, zcode), macOS desktop
//     `.app` bundles (Codex.app, DeepSeek Harness.app), Homebrew Cellar/Caskroom installs, explicit companion env
//     overrides, read-only install directories, uninstalled/pinned-only harnesses, and ACP harnesses running with
//     INFINITE_CODE_FOLLOW_LOCAL=0 always return `canUpdate: false` with a clear reason and a copyable command.
import { accessSync, constants, existsSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { findExecutable } from './cli-process.mjs'
import { installIdentity } from './install-identity.mjs'

export const OFFICIAL_NPM_REGISTRY = 'https://registry.npmjs.org'
export const OFFICIAL_GITHUB_API = 'https://api.github.com'

/**
 * Per-harness update source & command metadata (keyed by manifest id).
 * Every built-in harness in `harnesses/<id>/harness.json` has an entry here.
 *
 * Fields:
 *   npmPackage     official npm package name on registry.npmjs.org (for version check & npm global update)
 *   npmRegistry    optional explicit `--registry` flag required by npm install (e.g. cline)
 *   githubRepo     optional `<owner>/<repo>` for GitHub Releases latest-version check when not on npm
 *   selfUpdateArgs optional non-interactive argv for updating a user-writable native install of this CLI
 *   manualCommand  default copyable command shown when manual update is required
 *   manualReason   default Chinese explanation when the engine is inherently manual-only
 */
export const HARNESS_UPDATE_SPECS = Object.freeze({
  'claude-acp': Object.freeze({
    npmPackage: '@anthropic-ai/claude-code',
    selfUpdateArgs: Object.freeze(['update']),
    manualCommand: 'claude update',
    brewCommand: 'brew upgrade --cask claude-code',
  }),
  'codex-acp': Object.freeze({
    npmPackage: '@openai/codex',
    manualCommand: 'codex update',
    brewCommand: 'brew upgrade --cask codex',
    manualReason: '本机 Codex 为独立二进制或桌面端安装，请使用其自带方式更新',
  }),
  'hermes-acp': Object.freeze({
    githubRepo: 'NousResearch/hermes-agent',
    manualCommand: 'hermes update',
    manualReason: 'Hermes 使用 Git 与 Python 虚拟环境并管理网关服务，请用自带命令更新',
  }),
  'kimi-acp': Object.freeze({
    githubRepo: 'MoonshotAI/kimi-code',
    selfUpdateArgs: Object.freeze(['upgrade', '--yes']),
    manualCommand: 'kimi upgrade --yes',
  }),
  'grok-acp': Object.freeze({
    npmPackage: '@xai-official/grok',
    manualCommand: 'grok update',
  }),
  'antigravity-cli': Object.freeze({
    manualCommand: 'agy update',
    manualReason: 'Antigravity CLI 为原生官方安装器，请用自带命令更新',
  }),
  'dsh-acp': Object.freeze({
    npmPackage: '@deepseek-ai/dsh',
    manualCommand: 'npm install -g @deepseek-ai/dsh@latest',
  }),
  'pi-rpc': Object.freeze({
    npmPackage: '@earendil-works/pi-coding-agent',
    manualCommand: 'pi update',
  }),
  'opencode-acp': Object.freeze({
    npmPackage: 'opencode-ai',
    manualCommand: 'opencode upgrade',
    brewCommand: 'brew upgrade opencode',
  }),
  'qwen-acp': Object.freeze({
    npmPackage: '@qwen-code/qwen-code',
    manualCommand: 'npm install -g @qwen-code/qwen-code@latest',
  }),
  'cline-acp': Object.freeze({
    npmPackage: 'cline',
    npmRegistry: OFFICIAL_NPM_REGISTRY,
    manualCommand: `npm install -g cline@latest --registry ${OFFICIAL_NPM_REGISTRY}`,
  }),
  'auggie-acp': Object.freeze({
    npmPackage: '@augmentcode/auggie',
    manualCommand: 'npm install -g @augmentcode/auggie@latest',
  }),
  'devin-acp': Object.freeze({
    manualCommand: 'devin update',
    brewCommand: 'brew upgrade --cask devin-cli',
    manualReason: 'Devin CLI 为原生安装并带后台守护进程与自更新，请用自带命令更新',
  }),
  'cursor-cli': Object.freeze({
    manualCommand: 'cursor-agent update',
    manualReason: 'Cursor CLI 为原生安装器分发，请用自带命令更新',
  }),
  'amp-cli': Object.freeze({
    npmPackage: '@ampcode/cli',
    manualCommand: 'npm install -g @ampcode/cli@latest',
  }),
  'qoder-cli': Object.freeze({
    npmPackage: '@qoder-ai/qodercli',
    manualCommand: 'npm install -g @qoder-ai/qodercli@latest',
  }),
  'zcode-cli': Object.freeze({
    githubRepo: 'zai-org/ZCode',
    manualCommand: 'git pull && pnpm bootstrap && pnpm build:zcode',
    manualReason: 'ZCode 从源码仓库构建，请拉取最新代码后手动重新构建',
  }),
})

export function updateSpecFor(manifest) {
  const id = String(manifest?.id || '').trim()
  return (id && HARNESS_UPDATE_SPECS[id]) || null
}

// SemVer 2.0.0 comparator supporting pre-releases (`0.2.2-rc.5` < `0.2.2-rc.6` < `0.2.2`, `0.0.1796918443-g16645f`).
// Build metadata (`+...`) is ignored per SemVer spec. Returns -1, 0, 1, or null when either side is unparseable.
const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/
const NUM_ID = /^(?:0|[1-9]\d*)$/

export function normalizeVersion(raw) {
  const s = String(raw || '').trim()
  if (!s || s.length > 80) return ''
  const m = SEMVER_RE.exec(s)
  return m ? s.replace(/^v/, '') : ''
}

export function compareHarnessVersions(a, b) {
  const ma = SEMVER_RE.exec(String(a || '').trim())
  const mb = SEMVER_RE.exec(String(b || '').trim())
  if (!ma || !mb) return null
  for (let i = 1; i <= 3; i += 1) {
    const la = BigInt(ma[i])
    const lb = BigInt(mb[i])
    if (la !== lb) return la > lb ? 1 : -1
  }
  const pa = ma[4]
  const pb = mb[4]
  if (!pa && !pb) return 0
  if (!pa) return 1
  if (!pb) return -1
  const ia = pa.split('.')
  const ib = pb.split('.')
  const n = Math.max(ia.length, ib.length)
  for (let i = 0; i < n; i += 1) {
    if (i >= ia.length) return -1
    if (i >= ib.length) return 1
    const xa = ia[i]
    const xb = ib[i]
    if (xa === xb) continue
    const na = NUM_ID.test(xa)
    const nb = NUM_ID.test(xb)
    if (na && nb) return BigInt(xa) > BigInt(xb) ? 1 : -1
    if (na !== nb) return na ? -1 : 1
    return xa > xb ? 1 : -1
  }
  return 0
}

/** Whether `realPath` lives inside a macOS `.app` desktop bundle. */
export function isAppBundlePath(realPath) {
  return /\.app[\\/]Contents[\\/]/i.test(String(realPath || ''))
}

/** Whether `realPath` is managed by Homebrew (Cellar or Caskroom). */
export function isHomebrewPath(realPath) {
  const p = String(realPath || '').replace(/\\/g, '/')
  return /(?:^|\/)(?:opt\/homebrew|usr\/local|home\/linuxbrew\/\.linuxbrew)\/(?:Cellar|Caskroom)\//i.test(p)
}

/**
 * Infer the npm global prefix directory from a resolved package file path, e.g.:
 *   POSIX:   `<prefix>/lib/node_modules/<pkg>/...` -> `<prefix>`
 *   Windows: `<prefix>/node_modules/<pkg>/...`     -> `<prefix>`
 * Returns `''` when the file is not under a recognisable `node_modules/<pkg>` tree.
 */
export function inferNpmPrefix(realPath, packageName) {
  const pkg = String(packageName || '').trim()
  const raw = String(realPath || '').trim()
  if (!pkg || !raw) return ''
  const norm = raw.replace(/\\/g, '/')
  const needle = `/node_modules/${pkg}/`
  const idx = norm.lastIndexOf(needle)
  if (idx < 0) return ''
  let prefix = norm.slice(0, idx)
  if (prefix.endsWith('/lib')) prefix = prefix.slice(0, -4)
  if (!prefix) return '/'
  return process.platform === 'win32' ? resolve(prefix) : prefix
}

function isWritableDir(dir, checkAccess = accessSync) {
  if (!dir || !isAbsolute(dir)) return false
  try {
    checkAccess(dir, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Determine whether the kernel can safely execute an official update for `manifest` given its resolved `launch`.
 *
 * Returns:
 *   canUpdate       boolean
 *   installOrigin   'npm' | 'native' | 'app-bundle' | 'homebrew' | 'explicit-env' | 'readonly' | 'follow-off' | 'pin' | 'missing' | 'source' | 'unknown'
 *   source          'npm' | 'github' | 'none'
 *   packageName     string
 *   exec            null | { command: string, args: string[], display: string }
 *   manualCommand   string
 *   manualReason    string
 */
export function classifyUpdateCapability(manifest, launch, {
  env = process.env,
  platform = process.platform,
  checkAccess = accessSync,
  findBin = findExecutable,
  identityFn = installIdentity,
} = {}) {
  const spec = updateSpecFor(manifest)
  const meta = manifest?._meta?.['infinite-code'] || {}
  const protocol = meta.protocol || 'acp'
  const source = spec?.npmPackage ? 'npm' : spec?.githubRepo ? 'github' : 'none'
  const packageName = spec?.npmPackage || ''
  const fallbackInstall = meta.setup?.install || (manifest?.distribution?.npx?.package ? `npm install -g ${manifest.distribution.npx.package}` : '')
  const defaultManual = spec?.manualCommand || fallbackInstall

  const manual = (installOrigin, manualReason, manualCommand = defaultManual) => ({
    canUpdate: false,
    installOrigin,
    source,
    packageName,
    exec: null,
    manualCommand: String(manualCommand || ''),
    manualReason: String(manualReason || ''),
  })

  if (!spec) {
    return manual('unknown', '该引擎未配置官方自动更新规则，请按其官方文档手动更新', fallbackInstall)
  }

  // Companion harnesses (claude-acp, codex-acp) update the local companion CLI, not the npx wrapper.
  const isCompanion = Boolean(meta.follow?.companion?.env)
  const targetPath = isCompanion
    ? String(launch?.companion?.path || '')
    : (launch?.source === 'local' && launch?.found ? String(launch.binaryPath || '') : '')

  if (protocol === 'acp' && launch?.follow === false) {
    return manual('follow-off', '本机版本跟随已关闭（INFINITE_CODE_FOLLOW_LOCAL=0），请手动更新并重启内核', defaultManual)
  }

  if (isCompanion && launch?.companion?.explicit) {
    return manual('explicit-env', `当前 CLI 由环境变量 ${launch.companion.env} 显式指定，内核不代为覆盖`, defaultManual)
  }

  if (!targetPath) {
    if (launch?.source === 'pin') {
      const npmInstall = spec.npmPackage
        ? `npm install -g ${spec.npmPackage}@latest${spec.npmRegistry ? ` --registry ${spec.npmRegistry}` : ''}`
        : defaultManual
      return manual('pin', '当前按清单固定包运行、本机未安装对应 CLI，请先在本机安装后再使用一键更新', npmInstall)
    }
    return manual('missing', '本机未检测到该引擎 CLI，请先安装', fallbackInstall || defaultManual)
  }

  const id = identityFn(targetPath)
  const real = id?.real || targetPath

  if (isAppBundlePath(real)) {
    return manual('app-bundle', '当前 CLI 来自桌面应用程序包（.app），请通过对应桌面应用内置更新升级', '')
  }

  if (isHomebrewPath(real)) {
    return manual('homebrew', '当前 CLI 由 Homebrew 管理，请使用 Homebrew 更新', spec.brewCommand || defaultManual)
  }

  // Case 1: Official npm global installation matching this harness's official package.
  if (spec.npmPackage && id?.packageName === spec.npmPackage) {
    const npmBin = findBin('npm', env, platform, { requireMode: false })
    const npmCmd = `npm install -g ${spec.npmPackage}@latest${spec.npmRegistry ? ` --registry ${spec.npmRegistry}` : ''}`
    if (!npmBin) {
      return manual('npm', '未找到 npm 命令，请手动更新', npmCmd)
    }
    const prefix = inferNpmPrefix(real, spec.npmPackage)
    const writeTargets = prefix
      ? (platform === 'win32'
        ? [join(prefix, 'node_modules'), prefix]
        : [join(prefix, 'lib', 'node_modules'), existsSync(join(prefix, 'bin')) ? join(prefix, 'bin') : prefix])
      : [dirname(real)]
    if (!writeTargets.every(dir => isWritableDir(dir, checkAccess))) {
      return manual('readonly', '当前 npm 全局安装目录无写权限（内核不执行 sudo），请在终端手动更新', npmCmd)
    }
    const args = ['install', '-g']
    if (prefix) args.push('--prefix', prefix)
    args.push(`${spec.npmPackage}@latest`)
    if (spec.npmRegistry) args.push('--registry', spec.npmRegistry)
    return {
      canUpdate: true,
      installOrigin: 'npm',
      source,
      packageName,
      exec: {
        command: npmBin,
        args,
        display: npmCmd,
      },
      manualCommand: npmCmd,
      manualReason: '',
    }
  }

  // Case 2: Whitelisted official non-interactive CLI self-updater on a user-writable native installation.
  if (Array.isArray(spec.selfUpdateArgs) && spec.selfUpdateArgs.length > 0) {
    const dirWritable = isWritableDir(dirname(targetPath), checkAccess) || isWritableDir(dirname(real), checkAccess)
    if (!dirWritable) {
      return manual('readonly', '当前安装目录无写权限（内核不执行 sudo），请在终端手动更新', defaultManual)
    }
    return {
      canUpdate: true,
      installOrigin: 'native',
      source,
      packageName,
      exec: {
        command: targetPath,
        args: [...spec.selfUpdateArgs],
        display: defaultManual,
      },
      manualCommand: defaultManual,
      manualReason: '',
    }
  }

  // Case 3: Native / source / non-npm installation without safe kernel self-updater.
  const origin = manifest?.id === 'zcode-cli' ? 'source' : 'native'
  const reason = spec.manualReason || (spec.npmPackage
    ? '当前本机 CLI 并非通过官方 npm 包安装，请用自带方式更新以免覆盖不同来源安装'
    : '该引擎为原生安装方式，请用自带方式更新')
  return manual(origin, reason, defaultManual)
}
