import { formatShanghaiTime } from './api.js'
import { t as translate } from './i18n/index.js'
import { kernelText } from './i18n/kernel.js'
import { INSTALL_LABEL_RE } from './i18n/zh.js'
// #58 engine capability matrix (settings → 智能体与引擎 / 高级与诊断). Pure helpers, shared by components and tests.
// Status values come from get-state.harnesses[].status.state (src/harness/status.mjs); nothing is guessed here.

export const HARNESS_STATUS_ORDER = Object.freeze(['available', 'unknown', 'needs-auth', 'not-installed', 'error'])

const STATUS_META = Object.freeze({
  available: { get label() { return translate('common.available') }, tone: 'success', get group() { return translate('common.available') } },
  unknown: { get label() { return translate('common.unchecked') }, tone: '', get group() { return translate('common.unchecked') } },
  'needs-auth': { get label() { return translate('harnessMatrix.loginRequired') }, tone: 'warn', get group() { return translate('harnessMatrix.loginRequired') } },
  'not-installed': { get label() { return translate('settings.notInstalled') }, tone: 'info', get group() { return translate('settings.notInstalled') } },
  error: { get label() { return translate('harnessMatrix.error') }, tone: 'danger', get group() { return translate('harnessMatrix.error') } },
})

/** States that must not be picked as the default engine (the current value always stays selectable). */
export const BLOCKED_STATES = Object.freeze(['needs-auth', 'not-installed', 'error'])

export const MATRIX_COLUMNS = Object.freeze([
  { key: 'interject', get label() { return translate('harnessMatrix.interject') } },
  { key: 'checkpoint', get label() { return translate('harnessMatrix.checkpoint') } },
  { key: 'compaction', get label() { return translate('harnessMatrix.compact') } },
])

export function harnessState(h) {
  const s = String(h?.status?.state || '')
  return STATUS_META[s] ? s : 'unknown'
}

export function isHarnessInstalled(h) {
  if (!h) return false
  if (h.status?.installed === false) return false
  return harnessState(h) !== 'not-installed'
}

// Readiness changes as probes finish. Display order must not override the user's saved default.
export function defaultAgentHarness(harnesses, configured) {
  const key = String(configured || '').trim()
  const chosen = key && harnesses.find(h => h.id === key || h.engine === key)
  return chosen?.id || harnesses.find(h => isHarnessSelectable(h) && isHarnessInstalled(h))?.id
    || harnesses[0]?.id || 'hermes-acp'
}

export function statusMeta(state) {
  return STATUS_META[state] || STATUS_META.unknown
}

/** Split harnesses into installed (sorted by readiness) and missing (`not-installed`), preserving relative order. */
export function splitHarnessesByInstall(harnesses = []) {
  const list = Array.isArray(harnesses) ? harnesses : []
  const rank = { available: 0, 'needs-auth': 1, unknown: 2, error: 3 }
  const installed = list
    .filter(isHarnessInstalled)
    .sort((a, b) => (rank[harnessState(a)] ?? 9) - (rank[harnessState(b)] ?? 9))
  const missing = list.filter(h => !isHarnessInstalled(h))
  return { installed, missing }
}

/** true → 支持, false → 不支持, "version" → 视版本, "restart" → 重开 (#65 stream-json), absent/null → 未声明. */
export function capabilityLabel(v) {
  if (v === true) return { text: translate('harnessMatrix.supported'), tone: 'success' }
  if (v === false) return { text: translate('harnessMatrix.unsupported'), tone: '' }
  if (v === 'version') return { text: translate('harnessMatrix.versionSpecific'), tone: 'info' }
  if (v === 'restart') return { text: translate('harnessMatrix.restart'), tone: 'warn', title: translate('harnessMatrix.resumeViaNewProcessWithContext') }
  return { text: translate('harnessMatrix.undeclared'), tone: '' }
}

/** #65 adapter family shown next to the engine name. */
export function protocolLabel(h) {
  const p = String(h?.protocol || 'acp')
  if (p === 'stream-json') return { text: 'stream-json', title: translate('harnessMatrix.oneProcessPerTurnWithJson') }
  return { text: 'ACP', title: translate('harnessMatrix.agentClientProtocolWithPersistentResumable') }
}

export function isHarnessSelectable(h, currentId = '') {
  if (!h) return false
  if (String(h.id) === String(currentId)) return true
  return !BLOCKED_STATES.includes(harnessState(h))
}

/** Groups in HARNESS_STATUS_ORDER; empty groups are dropped; input order kept inside a group. */
export function groupHarnesses(harnesses = []) {
  const list = Array.isArray(harnesses) ? harnesses : []
  return HARNESS_STATUS_ORDER
    .map(state => ({ state, ...statusMeta(state), items: list.filter(h => harnessState(h) === state) }))
    .filter(g => g.items.length > 0)
}

/** The copyable command the user needs next: install when missing, login when unauthenticated. */
export function nextStepCommand(h) {
  const st = harnessState(h)
  const s = h?.status || {}
  if (st === 'not-installed') return s.install ? { kind: translate('harnessMatrix.install'), text: s.install } : null
  if (st === 'needs-auth') return s.login ? { kind: translate('harnessMatrix.login'), text: s.login } : (s.install ? { kind: translate('harnessMatrix.install'), text: s.install } : null)
  return null
}

export function harnessVersionLabel(h) {
  if (h.status?.installedVersion) return `v${h.status.installedVersion}`
  return h.version ? translate('harnessMatrix.manifestVersion', { version: h.version }) : ''
}

// #229 What the engine actually runs. Everything below is read from get-state.harnesses[].status (follow, set by the
// kernel's launch resolver and the ACP follower); nothing is inferred here.

/** A companion harness (an ACP wrapper around another CLI) surfaces its wrapper version in Advanced & Diagnostics. */
export function harnessAdapterLabel(h) {
  const v = String(h?.status?.adapterVersion || '')
  return v ? translate('harnessMatrix.adapterVersion', { version: v }) : ''
}

/** Tooltip of the version: the process serving this engine now and the version it reported at initialize. */
export function harnessRunningTitle(h) {
  const f = h?.status?.follow
  if (!f?.pid) return ''
  return f.runningVersion
    ? translate('harnessMatrix.followRunning', { pid: f.pid, version: f.runningVersion })
    : translate('harnessMatrix.followRunningPid', { pid: f.pid })
}

// The kernel names an installation whose version it could not verify by its identity (INSTALL_LABEL_RE).
function installLabel(label) {
  const m = INSTALL_LABEL_RE.exec(String(label || ''))
  return m ? translate('harnessMatrix.followInstallLabel', { id: m[1] }) : String(label || '')
}

/** True when the kernel runs with INFINITE_CODE_FOLLOW_LOCAL=0: one line for the whole matrix, not one per row. */
export function harnessFollowDisabled(harnesses = []) {
  return (Array.isArray(harnesses) ? harnesses : []).some(h => h?.status?.follow?.enabled === false)
}

/**
 * Notes about the installation an engine follows, most urgent first: a new version that failed to start (the old one
 * is not used), a version being checked, a command missing mid-update, replaced versions still finishing their
 * turns, the last switch, and a pinned or explicitly chosen launch.
 * @returns {{ key: string, badge: string, tone: string, text: string, title: string }[]}
 */
export function harnessFollowNotes(h, { formatTime = ms => formatShanghaiTime(ms, { includeSeconds: true }) } = {}) {
  const f = h?.status?.follow
  if (!f || f.enabled === false) return []
  const notes = []
  const add = (key, tone, badge, text) => notes.push({ key, tone, badge: translate(badge), text, title: text })
  if (f.preflight?.state === 'failed') {
    add('preflight-failed', 'danger', 'harnessMatrix.followPreflightFailed',
      translate('harnessMatrix.followPreflightFailedText', { error: kernelText(String(f.preflight.error || '').trim()) || translate('harnessMatrix.followNoReason') }))
  } else if (f.preflight?.state === 'pending') {
    add('preflight-pending', 'info', 'harnessMatrix.followPreflightPending', translate('harnessMatrix.followPreflightPendingText'))
  }
  if (Number(f.missingSince) > 0) {
    add('missing', 'warn', 'harnessMatrix.followMissing', translate('harnessMatrix.followMissingText', { time: formatTime(f.missingSince) }))
  }
  for (const [i, d] of (Array.isArray(f.draining) ? f.draining : []).entries()) {
    add(`draining-${i}`, 'warn', 'harnessMatrix.followDraining', translate('harnessMatrix.followDrainingText', {
      version: installLabel(d?.version), calls: Number(d?.calls) || 0, sessions: Number(d?.sessions) || 0, stops: Number(d?.stops) || 0,
    }))
  }
  if (f.lastSwitch?.at) {
    add('switched', 'success', 'harnessMatrix.followSwitched', translate('harnessMatrix.followSwitchedText', {
      from: installLabel(f.lastSwitch.from), to: installLabel(f.lastSwitch.to), time: formatTime(f.lastSwitch.at),
    }))
  }
  if (f.companion?.explicit) {
    add('explicit', '', 'harnessMatrix.followExplicit', translate('harnessMatrix.followExplicitText', { env: String(f.companion.env || ''), path: String(f.companion.path || '') }))
  } else if (f.source === 'pin' && f.pinnedVersion && !f.companion) {
    add('pinned', '', 'harnessMatrix.followPinned', translate('harnessMatrix.followPinnedText', { version: f.pinnedVersion }))
  }
  return notes
}

// #242 Engine update view model (shared by SettingsView & HarnessMatrix).
// Keeps all update i18n keys centralized in this module and strictly reflects kernel `status.update`.

export const HARNESS_UPDATE_UI = Object.freeze({
  get checkUpdates() { return translate('harnessMatrix.checkUpdates') },
  get checkingUpdates() { return translate('harnessMatrix.checkingUpdates') },
  get viewOutput() { return translate('harnessMatrix.updateViewOutput') },
  get manualKind() { return translate('harnessMatrix.updateManualKind') },
  checkToast(harnesses = []) {
    const updates = (Array.isArray(harnesses) ? harnesses : []).filter(h => h?.status?.update?.updateAvailable).length
    return updates > 0
      ? translate('harnessMatrix.updateCheckFound', { count: updates })
      : translate('harnessMatrix.updateCheckDone')
  },
  startedToast(label) {
    return translate('harnessMatrix.updateStarted', { label })
  },
})

function versionDisplay(raw) {
  const v = String(raw || '').trim()
  if (!v) return ''
  return v.startsWith('v') ? v : `v${v}`
}

/**
 * Pure UI projection of `h.status.update` for both Settings engine rows and the capability matrix.
 * Returns null when the harness is not installed locally or has no `status.update`.
 */
export function harnessUpdateView(h, { formatTime = ms => formatShanghaiTime(ms, { includeSeconds: true }) } = {}) {
  const u = h?.status?.update
  if (!u || !isHarnessInstalled(h)) return null
  const state = String(u.state || 'unknown')
  const latestVersion = String(u.latestVersion || '').trim()
  const updateAvailable = Boolean(u.updateAvailable && latestVersion)
  const canUpdate = Boolean(u.canUpdate)
  const checkError = String(u.checkError || '').trim()
  const manualCommand = String(u.manualCommand || '').trim()
  const manualReason = kernelText(String(u.manualReason || '').trim())
  const outputTail = String(u.outputTail || '').trim()

  const badgeByState = {
    checking: { text: translate('harnessMatrix.updateStateChecking'), tone: 'info', title: translate('harnessMatrix.checkingUpdates') },
    'up-to-date': { text: translate('harnessMatrix.updateStateUpToDate'), tone: 'success', title: latestVersion ? translate('harnessMatrix.updateLatestAvailable', { version: latestVersion }) : '' },
    available: { text: translate('harnessMatrix.updateStateAvailable'), tone: 'info', title: latestVersion ? translate('harnessMatrix.updateLatestAvailable', { version: latestVersion }) : '' },
    updating: { text: translate('harnessMatrix.updateStateUpdating'), tone: 'info', title: translate('harnessMatrix.updating') },
    succeeded: { text: translate('harnessMatrix.updateStateSucceeded'), tone: 'success', title: '' },
    failed: { text: translate('harnessMatrix.updateStateFailed'), tone: 'danger', title: kernelText(String(u.error || '')) },
    manual: { text: translate('harnessMatrix.updateStateManual'), tone: '', title: manualReason || translate('harnessMatrix.updateManualPrefix') },
    unknown: checkError
      ? { text: translate('harnessMatrix.updateStateUnknown'), tone: '', title: translate('harnessMatrix.updateCheckError', { error: checkError }) }
      : null,
  }
  const badge = Object.hasOwn(badgeByState, state) ? badgeByState[state] : null

  const latestLabel = updateAvailable ? translate('harnessMatrix.updateLatestArrow', { version: latestVersion }) : ''

  let button = null
  if (state === 'updating') {
    button = { label: translate('harnessMatrix.updating'), busy: true, disabled: true, primary: false, title: translate('harnessMatrix.updating') }
  } else if (canUpdate && (state === 'available' || state === 'failed' || state === 'unknown')) {
    button = {
      label: state === 'failed' ? translate('harnessMatrix.updateRetry') : translate('harnessMatrix.updateAction'),
      busy: false,
      disabled: false,
      primary: state === 'available',
      title: u.command ? translate('harnessMatrix.updateClickTitle', { command: u.command }) : translate('harnessMatrix.updateAction'),
    }
  }

  let detail = null
  if (state === 'updating') {
    const phaseKey = u.phase === 'switching'
      ? 'harnessMatrix.updatePhaseSwitching'
      : u.phase === 'preflighting'
        ? 'harnessMatrix.updatePhasePreflighting'
        : 'harnessMatrix.updatePhaseCommand'
    detail = { tone: 'info', text: translate(phaseKey), title: translate(phaseKey), outputTail: '' }
  } else if (state === 'succeeded' && Number(u.finishedAt) > 0) {
    const from = versionDisplay(u.fromVersion)
    const to = versionDisplay(u.toVersion || u.currentVersion)
    const time = formatTime(u.finishedAt)
    const text = from && to && from !== to
      ? translate('harnessMatrix.updateSucceededText', { from, to, time })
      : translate('harnessMatrix.updateSucceededSameText', { to: (to || u.toVersion || u.currentVersion || '—').replace(/^v/, ''), time })
    detail = { tone: 'success', text, title: text, outputTail }
  } else if (state === 'failed') {
    const errText = kernelText(String(u.error || '').trim()) || translate('harnessMatrix.followNoReason')
    const time = Number(u.finishedAt) > 0 ? formatTime(u.finishedAt) : ''
    const from = versionDisplay(u.fromVersion)
    const to = versionDisplay(u.toVersion)
    const text = from && to && from !== to && time
      ? translate('harnessMatrix.updateFailedVersions', { from, to, error: errText, time })
      : time
        ? translate('harnessMatrix.updateFailedText', { error: errText, time })
        : errText
    detail = { tone: 'danger', text, title: text, outputTail }
  } else if (state === 'manual') {
    const text = manualReason || translate('harnessMatrix.updateManualPrefix')
    detail = { tone: '', text, title: text, outputTail: '' }
  } else if (state === 'unknown' && checkError) {
    const text = translate('harnessMatrix.updateCheckError', { error: checkError })
    detail = { tone: '', text, title: text, outputTail: '' }
  }

  const manualCmd = state === 'manual' && manualCommand
    ? { kind: translate('harnessMatrix.updateManualKind'), text: manualCommand }
    : null

  return {
    state,
    phase: String(u.phase || ''),
    canUpdate,
    installOrigin: String(u.installOrigin || ''),
    latestVersion,
    updateAvailable,
    latestLabel,
    badge,
    button,
    detail,
    manualCommand: manualCmd,
  }
}
