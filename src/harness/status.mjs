// Harness availability status (#58). Pure helpers, zero dependencies.
//
// Five states, never guessed:
//   • available     — this process opened a real ACP session on the harness (session/new answered);
//   • not-installed — the launch command is not on PATH, or spawning it failed with ENOENT;
//   • needs-auth    — initialize / session/new / a prompt answered with an authentication error;
//   • error         — any other start/session failure (crash, timeout, incompatible upstream build);
//   • unknown       — nothing measured yet in this process (or only the initialize handshake). It is NOT
//                     reported as available: "没有真跑通就不许写可用".
// The recorded reason is the agent's own message (trimmed), so the UI can show why.
export { clearHarnessVersionCache } from './hermes-version.mjs'
import { hermesInstallVersion } from './hermes-version.mjs'
import { cliInstallVersion, companionVersionId } from './cli-version.mjs'
import { resolveHarnessLaunch } from './launch-resolver.mjs'
import { isAbsolute } from 'node:path'
import { findExecutable } from './cli-process.mjs'
import { detectSpecFor, resolveNativeBinary } from './detect-specs.mjs'

export const HARNESS_STATES = Object.freeze(['available', 'not-installed', 'needs-auth', 'error', 'unknown'])

/**
 * Flatten ACP SessionConfigSelect options, expanding nested `{ group, name, options: [...] }` groups
 * (e.g. DeepSeek Harness `dsh --profile acp`) into uniform `{ value, name, description, group, groupName }` items.
 */
export function flattenAcpConfigOptions(options, inherited = null, depth = 0) {
  if (!Array.isArray(options) || depth > 4) return []
  const out = []
  for (const opt of options) {
    if (typeof opt === 'string') {
      const value = opt.trim()
      if (value) out.push({ value, name: value, description: '', group: inherited?.group || '', groupName: inherited?.groupName || '' })
      continue
    }
    if (!opt || typeof opt !== 'object' || Array.isArray(opt)) continue
    if (Array.isArray(opt.options)) {
      const nextGroup = {
        group: String(opt.group || opt.id || opt.value || inherited?.group || '').trim(),
        groupName: String(opt.name || opt.label || inherited?.groupName || '').trim(),
      }
      out.push(...flattenAcpConfigOptions(opt.options, nextGroup, depth + 1))
      continue
    }
    const value = String(opt.value ?? opt.id ?? '').trim()
    if (!value) continue
    out.push({
      ...opt,
      value,
      name: String(opt.name || opt.label || value).trim() || value,
      description: String(opt.description || '').trim(),
      group: String(opt.group || inherited?.group || '').trim(),
      groupName: String(opt.groupName || inherited?.groupName || '').trim(),
    })
  }
  return out
}

const META_KEY = 'infinite-code'
const REASON_MAX = 300

// Authentication failures as the measured agents phrase them (evidence/k58/probe-matrix.json):
//   cline  "Authentication required: Call authenticate before starting a session"
//   qwen   "Authentication required: Use /auth to sign in or configure a model first."
//   gemini "Gemini API key is missing or not configured."
//   dsh    "llm-deepseek: no API key for provider route \"deepseek-official\"; …"
//   auggie "No API key found for unknown. Use /login or set an API key environment variable."
//   dsh-acp (openma) "Authentication required: no credential found for this provider: …"
const AUTH_RE = /authenticat|auth required|not (?:logged|signed) in|\bsign[ -]?in\b|\/login\b|\blog ?in\b|api[ _-]?key|credential|unauthori[sz]ed|oauth|token (?:has )?expired/i
// The status itself, however it is written: "HTTP 401", "API Error: 401", "(401)", "status":401, "401/403". The digits alone
// are no evidence (#401): a failed start names its command, and the worktree of card 401 is …/proj-00000000-401-1508.
// So not as a part of a path, file name, version, id or #401, as a line or column (cli.mjs:401) or an option (--port 401).
const HTTP_401_RE = /(?<![\w.#\\]|(?<!\bhttp)[/-]|\.\w{1,4}:|:\d+:|(?:^|\s)--?[a-z][\w-]*[ =])401(?!\w|-\d|\/(?!\d)|\.\w)/i

export function resolveOnPath(command, PATH = process.env.PATH || '') {
  if (!command || (!isAbsolute(command) && /[\\/]/.test(command))) return null
  return findExecutable(command, { PATH, PATHEXT: process.env.PATHEXT }, process.platform, { requireMode: false })
}

/** How the kernel starts this harness: `{ via, command, args, package }` (mirrors resolveAcpManifest). */
export function launchOf(manifest) {
  if (manifest?.launch?.command) return { via: 'launch', command: manifest.launch.command, args: [...(manifest.launch.args || [])], package: '' }
  const d = manifest?.distribution || {}
  if (d.npx?.package) return { via: 'npx', command: 'npx', args: ['-y', d.npx.package, ...(d.npx.args || [])], package: d.npx.package }
  if (d.uvx?.package) return { via: 'uvx', command: 'uvx', args: [d.uvx.package, ...(d.uvx.args || [])], package: d.uvx.package }
  if (d.binary) return { via: 'binary', command: '', args: [], package: '' }
  return { via: '', command: '', args: [], package: '' }
}

/** Copyable setup hints (install / login are commands, note is prose): manifest `setup` wins; npx/uvx derive a pinned install. */
export function setupOf(manifest) {
  const setup = manifest?._meta?.[META_KEY]?.setup || {}
  const l = launchOf(manifest)
  let install = setup.install || ''
  if (!install && l.via === 'npx') install = `npm install -g ${l.package}`
  if (!install && l.via === 'uvx') install = `uv tool install ${l.package}`
  return { install, login: setup.login || '', note: setup.note || '', docs: setup.docs || '' }
}

const clip = s => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > REASON_MAX ? `${t.slice(0, REASON_MAX - 1)}…` : t
}

/** Text of an error including the JSON-RPC `data` (agents put the useful part there: auggie `data.details`). */
export function failureText(err) {
  if (!err) return ''
  let data = ''
  if (err.data !== undefined) { try { data = typeof err.data === 'string' ? err.data : JSON.stringify(err.data) } catch {} }
  return [String(err.message || err), data].filter(Boolean).join(' ')
}

/** Error → `{ state, reason }`; state is not-installed | needs-auth | error. */
export function classifyHarnessAvailability(err) {
  const text = failureText(err)
  // ENOENT = spawn found no binary; exit 127 = the shell/npx wrapper found no command (cline via npmmirror: the
  // platform package @cline/cli-darwin-arm64@3.0.76 is missing, evidence/k58/kernel-probe/cline-acp.json).
  if (err?.code === 'ENOENT' || /\bENOENT\b|spawn .* not found|command not found|\bcode=127\b/i.test(text)) return { state: 'not-installed', reason: clip(text) }
  if (AUTH_RE.test(text) || HTTP_401_RE.test(text)) return { state: 'needs-auth', reason: clip(text) }
  return { state: 'error', reason: clip(text) }
}

/**
 * #229 status.follow: which local installation the harness follows, and what its adapter does about it right now.
 *   source 'local' = a CLI installed on this host is launched; 'pin' = the npx/uvx pin (pinnedVersion) is.
 *   companion      = the local CLI handed to an ACP wrapper through `env` (explicit: the user set that variable).
 *   From the adapter (absent with --no-engine): runningVersion/pid of the live process, preflight of a new
 *   installation ({ state: pending|ok|failed, error }), switches and lastSwitch ({ at, reason, from, to }),
 *   missingSince (a local command vanished and is waited for), draining (replaced installations that still finish a
 *   turn or hold an unconfirmed stop).
 */
function followSummary(followed, companionVersion, adapter) {
  let live = null
  try { live = typeof adapter?.followStatus === 'function' ? adapter.followStatus() : null } catch {}
  return {
    enabled: followed.follow,
    source: followed.source,
    ...(followed.pinnedVersion ? { pinnedVersion: followed.pinnedVersion } : {}),
    ...(followed.companion ? { companion: {
      env: followed.companion.env, path: followed.companion.path, explicit: followed.companion.explicit, version: companionVersion,
    } } : {}),
    ...(live ? {
      runningVersion: live.runningVersion || '',
      pid: live.pid || null,
      preflight: live.preflight || null,
      switches: live.switches || 0,
      lastSwitch: live.lastSwitch || null,
      missingSince: live.missingSince || 0,
      draining: Array.isArray(live.draining) ? live.draining : [],
    } : {}),
  }
}

/**
 * #347 The filesystem half of a status row: which binaries this host has for the harness, what its next launch resolves
 * to and the versions recorded for those files. Everything harnessStatus reads from disk is read here, so a caller that
 * answers requests can keep the result (./install-detections.mjs) and still report live adapter state.
 */
export function detectHarnessInstall(manifest, { PATH, env = process.env, home } = {}) {
  const l = launchOf(manifest)
  if (l.via === 'binary' && !manifest?.launch) return { launcherCheck: null, native: null, followed: null, localInPlace: false, binaryPath: '', launchedVersion: '', companionVersion: '', hermesVersion: '' }
  const hasExplicitPath = PATH !== undefined
  const launcherCheck = l.via !== 'launch'
    ? resolveNativeBinary({}, { env, PATH, home, includeExtraDirs: !hasExplicitPath, fallbackCommand: l.command })
    : null
  const spec = detectSpecFor(manifest)
  const native = (l.via === 'launch' || spec)
    ? resolveNativeBinary(manifest, { env, PATH, home, includeExtraDirs: !hasExplicitPath, fallbackCommand: l.command })
    : launcherCheck
  // #229 What the adapter launches (./launch-resolver.mjs): a CLI installed on this host replaces the npx/uvx pin of a
  // manifest that names it (follow.commands; before #229 only dsh, by its detect spec).
  const followed = resolveHarnessLaunch(manifest, { env, PATH, home, includeExtraDirs: !hasExplicitPath })
  const localInPlace = l.via !== 'launch' && followed.source === 'local' && followed.found
  const binaryPath = (localInPlace && followed.binaryPath) || native?.path || launcherCheck?.path || ''
  const companion = followed.companion
  return {
    launcherCheck, native, followed, localInPlace, binaryPath,
    // The version of what is launched from this host: its recorded `--version`, or the version its npm package states
    // (known without running anything). '' until one of them is.
    launchedVersion: (localInPlace || l.via === 'launch') && binaryPath
      ? cliInstallVersion(manifest.id, binaryPath) || (followed.binaryPath === binaryPath ? followed.version : '') : '',
    companionVersion: companion ? cliInstallVersion(companionVersionId(manifest.id), companion.path) || companion.version || '' : '',
    hermesVersion: manifest?.id === 'hermes-acp' && native?.path ? hermesInstallVersion(native.path) : '',
  }
}

/**
 * Status of one registered harness, as get-state.harnesses reports it.
 * `detection` is a kept detectHarnessInstall() result: with it nothing is read from disk. Absent = detect now. null =
 * this host was not looked at yet: the row is unknown and not installed, whatever a session or a saved catalog says.
 * @param {{ manifest: object, adapter?: object|null, noEngine?: boolean, PATH?: string, detection?: object|null }} o
 */
export function harnessStatus({ manifest, adapter = null, noEngine = false, PATH, env = process.env, home, discovery = null, probing = false, adapterCatalogSuperseded = false, update = null, detection = detectHarnessInstall(manifest, { PATH, env, home }) }) {
  const setup = setupOf(manifest)
  const l = launchOf(manifest)
  const base = { ...setup, command: [l.command, ...l.args].filter(Boolean).join(' '), via: l.via, ...(update ? { update } : {}) }
  if (l.via === 'binary' && !manifest?.launch) {
    return { ...base, installed: false, binaryPath: '', modelCount: 0, probing: false, state: 'not-installed', reason: 'distribution.binary 需要先下载解压，内核不会自动安装；请改用 launch.command 指向本机已装命令', stage: 'static', checkedAt: 0 }
  }
  if (!detection) {
    return { ...base, installed: false, binaryPath: '', modelCount: 0, probing: false, state: 'unknown', reason: '尚未检测本机安装，后台检测完成后自动更新', stage: 'static', checkedAt: 0 }
  }
  const { launcherCheck, native, followed, localInPlace, binaryPath, launchedVersion, companionVersion } = detection
  if (localInPlace) {
    base.via = 'launch'
    base.command = [followed.name, ...followed.args].join(' ')
  } else if (launcherCheck && !launcherCheck.found) {
    return { ...base, installed: false, binaryPath: '', modelCount: 0, probing: false, state: 'not-installed', reason: `命令 ${l.command || '(空)'} 不在 PATH 上`, stage: 'static', checkedAt: 0 }
  }
  const h = typeof adapter?.health === 'function' ? adapter.health() : null
  // A pinned distribution may work through npx without a global CLI. Never download it
  // during discovery. Only a real attempt can outweigh a negative native PATH lookup.
  const canProbePackage = !noEngine && Boolean(adapter && launcherCheck?.found && l.via === 'npx' && !localInPlace)
  const installedLocal = native?.found || localInPlace
  const measuredPackage = canProbePackage && !installedLocal && ['available', 'needs-auth', 'error'].includes(h?.state)
  if (canProbePackage && !installedLocal) base.canProbePackage = true
  if (!installedLocal && !measuredPackage) {
    return { ...base, installed: false, binaryPath: '', modelCount: 0, probing: false, state: 'not-installed', reason: `未检测到本机命令 ${native?.command || l.command || '(空)'}`, stage: 'static', checkedAt: 0 }
  }
  const adapterModels = Array.isArray(adapter?.models) ? adapter.models.length : 0
  const discoveredModels = Array.isArray(discovery?.models) ? discovery.models.length : 0
  const extra = {
    installed: true,
    binaryPath,
    // #129 Hermes: its install stamp. #158 Any other CLI launched from this host (#229: also one replacing its
    // npx/uvx pin). #229 An ACP wrapper with a companion CLI: the version of that CLI (the agent that runs), with
    // the wrapper's own version in adapterVersion. A bare npx/uvx pin runs the manifest version: none.
    ...(manifest?.id === 'hermes-acp' ? { installedVersion: detection.hermesVersion }
      : followed.companion ? { installedVersion: companionVersion, adapterVersion: launchedVersion || followed.version || '' }
        : base.via === 'launch' && binaryPath ? { installedVersion: launchedVersion } : {}),
    follow: followSummary(followed, companionVersion, adapter),
    modelCount: ((adapterCatalogSuperseded || adapter?.catalogStale) && discoveredModels > 0) ? discoveredModels : Math.max(adapterModels, discoveredModels),
    probing: Boolean(probing),
  }
  const hHasState = Boolean(h && HARNESS_STATES.includes(h.state) && h.state !== 'unknown')
  const hAt = Number(h?.at) || 0
  const dHasState = Boolean(discovery && HARNESS_STATES.includes(discovery.state) && discovery.state !== 'unknown')
  const dAt = Number(discovery?.checkedAt) || 0
  if (hHasState && (measuredPackage || !dHasState || noEngine || !adapter || hAt >= dAt)) {
    return { ...base, ...extra, state: h.state, reason: String(h.reason || ''), stage: String(h.stage || ''), checkedAt: hAt }
  }
  // A local catalog records a completed read but cannot supersede measured session health.
  const local = discovery?.state === 'unknown' && discovery.stage === 'local'
  if (!noEngine && (local || (adapter && dHasState))) {
    return { ...base, ...extra, state: discovery.state, reason: String(discovery.reason || ''), stage: String(discovery.stage || 'discovery'), checkedAt: dAt }
  }
  if (noEngine || !adapter) {
    return { ...base, ...extra, state: 'unknown', reason: noEngine ? '内核以 --no-engine 启动，未挂载引擎' : '当前内核进程未启用该引擎', stage: 'static', checkedAt: 0 }
  }
  return { ...base, ...extra, state: 'unknown', reason: String(h?.reason || '尚未检测：正在等待后台探测或手动刷新'), stage: String(h?.stage || ''), checkedAt: Number(h?.at) || 0 }
}
