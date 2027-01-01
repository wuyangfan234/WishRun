import { t as translate } from './i18n/index.js'
import {
  DEFAULT_CHIEF_REPLY_MAX_CHARS,
  MAX_CHIEF_REPLY_MAX_CHARS,
  MIN_CHIEF_REPLY_MAX_CHARS,
} from '../../../src/shared/reply-length.mjs'
// #41 Settings page tabs and draft handling (no JSX so `node --test` can import it).

/** Primary minimalist navigation tabs for Settings. */
export const SETTINGS_TABS = Object.freeze([
  { id: 'general', get label() { return translate('settings.general') }, get desc() { return translate('settings.themePaletteAutopilotAndAlerts') } },
  { id: 'agents', get label() { return translate('settings.agentsEngines') }, get desc() { return translate('settings.defaultLeadLocalClisAndInstructions') } },
  { id: 'projects', get label() { return translate('settings.projectsTab') }, get desc() { return translate('settings.cloneDirectoryAndLinkedRepositories') } },
  { id: 'memory', get label() { return translate('memory.tab') }, get desc() { return translate('memory.desc') } },
  { id: 'notifications', get label() { return translate('push.tab') }, get desc() { return translate('push.desc') } },
  { id: 'remote', get label() { return translate('remote.tab') }, get desc() { return translate('remote.desc') } },
  { id: 'security', get label() { return translate('settings.securityData') }, get desc() { return translate('settings.loginRetentionAndAllowedDomains') } },
])

/** #578 Tabs of someone who is not the administrator: the look of this browser, their projects, their password. */
const MEMBER_TABS = Object.freeze([
  { id: 'general', get label() { return translate('settings.general') }, get desc() { return translate('account.generalDesc') } },
  { id: 'projects', get label() { return translate('settings.projectsTab') }, get desc() { return translate('account.projectsDesc') } },
  { id: 'security', get label() { return translate('account.mine') }, get desc() { return translate('account.mineDesc') } },
])
export const settingsTabs = member => (member ? MEMBER_TABS : SETTINGS_TABS)

/** Secondary entry keeping the `diagnostics` id so deep links (quota strip, ⌘K) keep working. */
export const SETTINGS_ADVANCED_TAB = Object.freeze({
  id: 'diagnostics',
  get label() { return translate('settings.advancedDiagnostics') },
  get desc() { return translate('settings.limitsSafeguardsEngineCapabilitiesStorageAnd') },
})

/** In-page jump sections inside Settings -> Advanced & Diagnostics (sticky nav + anchor targets). */
export const SETTINGS_ADV_SECTIONS = Object.freeze([
  { id: 'overview', anchor: 'adv-overview', get label() { return translate('settings.advNavOverview') } },
  { id: 'config', anchor: 'adv-config', get label() { return translate('settings.advNavConfig') } },
  { id: 'storage', anchor: 'adv-storage', get label() { return translate('settings.advNavStorage') } },
  { id: 'diagnostics', anchor: 'adv-diagnostics', get label() { return translate('settings.advNavDiagnostics') } },
])

/** Edge-overflow flags for the horizontally scrollable sticky advanced section nav. */
export function computeAdvNavEdges({ scrollLeft = 0, clientWidth = 0, scrollWidth = 0, threshold = 2 } = {}) {
  const maxScroll = Math.max(0, scrollWidth - clientWidth)
  if (maxScroll <= threshold) return { left: false, right: false }
  return {
    left: scrollLeft > threshold,
    right: scrollLeft + clientWidth < scrollWidth - threshold,
  }
}

/**
 * Compute the target horizontal scrollLeft for the sticky advanced section nav so the active
 * link stays completely visible and clear of any edge fade indicator.
 */
export function computeAdvNavScrollLeft({
  scrollLeft = 0,
  clientWidth = 0,
  scrollWidth = 0,
  itemLeft = 0,
  itemWidth = 0,
  edgePad = 24,
} = {}) {
  const maxScroll = Math.max(0, scrollWidth - clientWidth)
  if (maxScroll <= 1 || clientWidth <= 0 || itemWidth <= 0) return 0
  const clamp = v => Math.max(0, Math.min(maxScroll, Math.round(v)))
  if (itemWidth >= clientWidth) return clamp(itemLeft)
  const effPad = Math.max(0, Math.min(edgePad, Math.floor((clientWidth - itemWidth) / 2)))
  const itemRight = itemLeft + itemWidth
  const minVisLeft = scrollLeft + (scrollLeft > 2 ? effPad : 0)
  const maxVisRight = scrollLeft + clientWidth - (scrollLeft < maxScroll - 2 ? effPad : 0)
  if (itemLeft >= minVisLeft && itemRight <= maxVisRight) return clamp(scrollLeft)
  if (itemLeft < minVisLeft) {
    return clamp(itemLeft <= effPad ? 0 : itemLeft - effPad)
  }
  const desiredRight = itemRight >= scrollWidth - effPad ? scrollWidth : itemRight + effPad
  return clamp(desiredRight - clientWidth)
}

/** #390 A section jump stays pinned at most this long; user input ends it sooner. */
export const ADV_JUMP_HOLD_MS = 10_000
/** #390 Longest a jump may still be moving. Being off target later means something else scrolled the page. */
export const ADV_JUMP_FLIGHT_MS = 1_500
const ADV_JUMP_TOLERANCE_PX = 2

/** #390 Scroll offset that puts a section at its resting place (`targetTop` is measured in scroll content). */
export function computeAdvJumpTop({ targetTop = 0, marginTop = 0, maxScroll = 0 } = {}) {
  return Math.max(0, Math.min(Math.max(0, maxScroll), targetTop - marginTop))
}

/**
 * #390 Next step for a pinned section jump. Scrolling never changes `wantTop`; only layout does (for example
 * storage stats arriving above the target). So a changed `wantTop` asks for a realign, while being off an
 * unchanged `wantTop` after landing means the page was scrolled by someone else and the pin has to go.
 * @returns {'hold' | 'landed' | 'realign' | 'release'}
 */
export function stepAdvJump(jump, { now = 0, scrollTop = 0, wantTop = 0 } = {}) {
  if (now >= jump.until) return 'release'
  if (jump.wantTop == null) return 'hold'
  if (Math.abs(wantTop - jump.wantTop) > ADV_JUMP_TOLERANCE_PX) return 'realign'
  if (Math.abs(scrollTop - wantTop) <= ADV_JUMP_TOLERANCE_PX) return 'landed'
  return jump.landed || now >= jump.flightUntil ? 'release' : 'hold'
}

const ALL_TABS = Object.freeze([...SETTINGS_TABS, SETTINGS_ADVANCED_TAB])
const TAB_IDS = ALL_TABS.map(t => t.id)
const TAB_ALIASES = {
  chief: 'agents',
  engine: 'agents',
  engines: 'agents',
  charter: 'agents',
  runtime: 'diagnostics',
  advanced: 'diagnostics',
  appearance: 'general',
  project: 'projects',
  repos: 'projects',
  data: 'security',
  auth: 'security',
}

export function normalizeSettingsTab(raw, member = false) {
  const v = String(raw || '').trim()
  const id = TAB_IDS.includes(v) ? v : TAB_ALIASES[v] || 'general'
  return !member || MEMBER_TABS.some(t => t.id === id) ? id : 'general'
}

export function settingsTabLabel(raw, member = false) {
  const id = normalizeSettingsTab(raw, member)
  return (member ? MEMBER_TABS : ALL_TABS).find(t => t.id === id)?.label || translate('nav.settings')
}

const MIN = 60000

/** Editable text/number fields of the settings page (switches and selects save immediately instead). */
export function draftsFromSettings(settings = {}) {
  const s = settings || {}
  return {
    chiefAgentId: s.chiefAgentId || 'agent-chief',
    defaultHarness: s.defaultHarness || 'hermes-acp',
    maxConcurrentBuilds: String(s.maxConcurrentBuilds || 2),
    defaultCloneRoot: s.defaultCloneRoot || '',
    charter: s.charter || '',
    buildStallWarnMin: String(Math.max(1, Math.round((s.buildStallWarnMs || 600000) / MIN))),
    buildStallHealMin: String(Math.max(5, Math.round((s.buildStallHealMs || 1800000) / MIN))),
    buildStallCooldownMin: String(Math.max(1, Math.round((s.buildStallCooldownMs || 300000) / MIN))),
    contextWarnPercent: String(s.contextWarnPercent ?? 80),
    chiefReplyMaxChars: String(s.chiefReplyMaxChars ?? DEFAULT_CHIEF_REPLY_MAX_CHARS),
    testGateTimeoutSec: String(s.testGateTimeoutSec ?? 300),
    retentionDays: String(s.retentionDays || 30),
    topicAutoArchiveDays: String(s.topicAutoArchiveDays || 30),
    allowedHosts: typeof s.allowedHosts === 'string' ? s.allowedHosts : '',
  }
}

/** Fields saved through the save bar (selects save on change and are not counted as unsaved). */
export const DRAFT_SAVE_KEYS = Object.freeze([
  'maxConcurrentBuilds',
  'defaultCloneRoot',
  'charter',
  'buildStallWarnMin',
  'buildStallHealMin',
  'buildStallCooldownMin',
  'contextWarnPercent',
  'chiefReplyMaxChars',
  'testGateTimeoutSec',
  'retentionDays',
  'topicAutoArchiveDays',
  'allowedHosts',
])

export function diffDraftKeys(drafts = {}, base = {}) {
  return DRAFT_SAVE_KEYS.filter(k => String(drafts[k] ?? '') !== String(base[k] ?? ''))
}

export function draftTab(key) {
  if (key === 'charter') return 'agents'
  if (key === 'defaultCloneRoot') return 'projects'
  if (key === 'allowedHosts') return 'remote'
  if (key === 'retentionDays' || key === 'topicAutoArchiveDays') return 'security'
  return 'diagnostics'
}

const STALL_KEYS = ['buildStallWarnMin', 'buildStallHealMin', 'buildStallCooldownMin']

/** Draft keys a save-bar save actually writes (`buildSettingsPatch` writes all three stall fields together). */
export function savedDraftKeys(keys = []) {
  const set = new Set(keys)
  if (STALL_KEYS.some(k => set.has(k))) STALL_KEYS.forEach(k => set.add(k))
  return [...set]
}

/**
 * After a successful save, put the saved keys back to what the kernel stored. Inputs are clamped
 * (heal ≥ warn + 1, retention ≤ 365, warn % in 10–99), so the stored value can differ from the typed one;
 * without this the save bar would keep counting those fields as unsaved.
 */
export function syncDraftsAfterSave(drafts = {}, keys = [], savedSettings = null, submitted = drafts) {
  if (!savedSettings) return drafts
  const stored = draftsFromSettings(savedSettings)
  const next = { ...drafts }
  for (const k of savedDraftKeys(keys)) {
    // A response acknowledges the submitted revision, including linked fields.
    // A second edit made while the request was in flight still belongs to the user.
    if (k in stored && drafts[k] === submitted[k]) next[k] = stored[k]
  }
  return next
}

/** After a failed immediate save (selects), put the patched keys back to the last saved value. */
export function rollbackDrafts(drafts = {}, patch = {}, base = {}) {
  const next = { ...drafts }
  for (const k of Object.keys(patch || {})) if (k in base) next[k] = base[k]
  return next
}

const clampInt = (v, lo, hi, fallback) => {
  const n = Math.floor(Number(v))
  if (!Number.isFinite(n)) return fallback
  return Math.max(lo, Math.min(hi, n))
}

/** Build the `save-settings` patch for the changed fields only (unchanged settings are left as they are). */
export function buildSettingsPatch(drafts = {}, keys = DRAFT_SAVE_KEYS) {
  const patch = {}
  const set = new Set(keys)
  if (set.has('maxConcurrentBuilds')) patch.maxConcurrentBuilds = clampInt(drafts.maxConcurrentBuilds, 1, 16, 2)
  if (set.has('defaultCloneRoot')) patch.defaultCloneRoot = String(drafts.defaultCloneRoot || '').trim()
  if (set.has('charter')) patch.charter = String(drafts.charter || '')
  if (set.has('buildStallWarnMin') || set.has('buildStallHealMin') || set.has('buildStallCooldownMin')) {
    const warnMs = clampInt(drafts.buildStallWarnMin, 1, 240, 10) * MIN
    const healMs = Math.max(warnMs + MIN, clampInt(drafts.buildStallHealMin, 5, 720, 30) * MIN)
    patch.buildStallWarnMs = warnMs
    patch.buildStallHealMs = healMs
    patch.buildStallCooldownMs = clampInt(drafts.buildStallCooldownMin, 1, 60, 5) * MIN
  }
  if (set.has('contextWarnPercent')) patch.contextWarnPercent = clampInt(drafts.contextWarnPercent, 10, 99, 80)
  // Bounds follow the kernel's shared constants (src/shared/reply-length.mjs) so the page cannot drift from the server clamp.
  if (set.has('chiefReplyMaxChars')) patch.chiefReplyMaxChars = clampInt(drafts.chiefReplyMaxChars, MIN_CHIEF_REPLY_MAX_CHARS, MAX_CHIEF_REPLY_MAX_CHARS, DEFAULT_CHIEF_REPLY_MAX_CHARS)
  if (set.has('testGateTimeoutSec')) patch.testGateTimeoutSec = clampInt(drafts.testGateTimeoutSec, 30, 3600, 300)
  if (set.has('retentionDays')) patch.retentionDays = clampInt(drafts.retentionDays, 1, 365, 30)
  if (set.has('topicAutoArchiveDays')) patch.topicAutoArchiveDays = clampInt(drafts.topicAutoArchiveDays, 1, 365, 30)
  // #71: validated by the kernel (bad entries reject the save); stored canonical, applied on the next start.
  if (set.has('allowedHosts')) patch.allowedHosts = String(drafts.allowedHosts || '').trim()
  return patch
}

function exactCount(v) {
  const n = Number(v)
  return Number.isInteger(n) && n >= 0 ? n : null
}

/**
 * 移除项目 is always offered: delete-project stops the project's builds and removes its cards, topics and
 * documents in one go. This builds the informed-consent text from the kernel's dry-run preview
 * (`delete-project { dryRun: true }` → `preview`). A count that is missing is left out rather than guessed.
 */
export function projectDeleteGuard(name = '', preview = null) {
  const label = String(name || '').trim() || translate('settings.thisProject')
  const cascade = preview?.cascade || {}
  const cards = exactCount(cascade.todos)
  const topics = exactCount(cascade.topics)
  const docs = exactCount(cascade.documents)
  const running = exactCount(preview?.running)
  const queued = exactCount(preview?.queued)
  const parts = [
    cards === null ? translate('settings.allCards') : translate('settings.cards2', { cards }),
    topics === null ? translate('settings.allTopics') : translate('settings.topics', { topics }),
  ]
  const what = translate('settings.projectContents', { items: parts.join(translate('punctuation.list')), docs: docs === null ? translate('settings.relatedDocuments') : translate('settings.documents', { docs }) })
  const clauses = [translate('settings.removeProjectAndIts', { label, what })]
  if (running === null) clauses.push(translate('settings.runningBuildsWillStop'))
  else if (running > 0) clauses.push(translate('settings.activeBuildsWillStop', { running }))
  if (queued > 0) clauses.push(translate('settings.queuedCardsWillLeaveTheQueue', { queued }))
  clauses.push(translate('settings.theRepositoryWillStayOnDisk'))
  return { blocked: false, confirmTitle: translate('settings.removeProject2', { label }), confirmMessage: translate('common.sentence', { text: clauses.join(translate('punctuation.clause')) }) }
}

/** Toast after a successful delete-project: how many cards were removed and builds stopped. */
export function projectDeletedNotice(name = '', res = null) {
  const label = String(name || '').trim() || translate('common.project')
  const cards = exactCount(res?.cascade?.todos)
  const stopped = Array.isArray(res?.stopped) ? res.stopped.filter(s => s && s.ok !== false && s.fromPhase !== 'queued').length : null
  const bits = []
  if (cards !== null) bits.push(translate('settings.deletedCards', { cards }))
  if (stopped !== null) bits.push(translate('settings.stoppedBuilds', { stopped }))
  return bits.length ? translate('settings.removed', { label, second: bits.join(translate('punctuation.comma')) }) : translate('settings.removed2', { label })
}
