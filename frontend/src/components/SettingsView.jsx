import Migration from './Migration.jsx'
import { MaintenanceHeader, MaintenanceSpace, MaintenanceSteps, ManualResult } from './MaintenanceReport.jsx'
import { kernelText } from '../lib/i18n/kernel.js'
import { localeTag, t as translate } from '../lib/i18n/index.js'
import MemorySettings from './MemorySettings.jsx'
import RemoteAccessSettings from './RemoteAccessSettings.jsx'
import NotificationSettings from './NotificationSettings.jsx'
import LanguageSwitch from './LanguageSwitch.jsx'
import SettingsFinder, { SettingsFindButton, useSettingsJump } from './SettingsFinder.jsx'
import { useSelectionGlide } from './useSelectionGlide.js'
import { WORKBENCH_NAME } from '../lib/brand.js'
import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  ArrowLeft,
  ArrowUpCircle,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Compass,
  Copy,
  Cpu,
  FolderGit2,
  FolderOpen,
  Globe,
  Info,
  LogOut,
  Minus,
  Monitor,
  Plus,
  RefreshCw,
  Save,
  Shield,
  SlidersHorizontal,
  Trash2,
  Undo2,
} from 'lucide-react'
import { LampMoonIcon, LampSunIcon, OrbitKnowledgeIcon, OrbitPaletteIcon } from './Icons.jsx'
import { isReducedMotion, usePresence } from '../lib/motion.js'
import { SIDEBAR_STYLES } from '../lib/sidebar-motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import useHoldPage, { DraftCount, isChanged } from './useHoldPage.js'
import useSavebarRoom from './useSavebarRoom.js'
import { copyTextSafe, formatShanghaiTime, logoutAllSessions, resetProjectAvatar, rpc, saveAuthSettings, uploadProjectAvatar } from '../lib/api.js'
import { authDraftFrom, buildAuthPatch, hasAuthDraftChanges } from '../lib/auth-settings.js'
import { formatHarnessLabel } from '../lib/agent-avatar.js'
import ProjectAvatar from './ProjectAvatar.jsx'
import ProjectAvatarPicker from './ProjectAvatarPicker.jsx'
import ProjectGithubBadge from './ProjectGithubBadge.jsx'
import { PALETTES, normalizePalette } from '../lib/theme.js'
import { UI_SCALE_DEFAULT, UI_SCALE_MAX, UI_SCALE_MIN, UI_SCALE_PRESETS, UI_SCALE_STEP } from '../lib/ui-scale.js'
import { MAX_CHIEF_REPLY_MAX_CHARS, MIN_CHIEF_REPLY_MAX_CHARS } from '../../../src/shared/reply-length.mjs'
import {
  ADV_JUMP_FLIGHT_MS,
  ADV_JUMP_HOLD_MS,
  SETTINGS_ADV_SECTIONS,
  SETTINGS_ADVANCED_TAB,
  buildSettingsPatch,
  computeAdvJumpTop,
  computeAdvNavEdges,
  computeAdvNavScrollLeft,
  diffDraftKeys,
  draftTab,
  draftsFromSettings,
  savedDraftKeys,
  rollbackDrafts,
  stepAdvJump,
  syncDraftsAfterSave,
  normalizeSettingsTab,
  projectDeleteGuard,
  projectDeletedNotice,
  settingsTabs,
} from '../lib/settings-view.js'
import {
  audioStatusLabel,
  desktopPermissionHint,
  getAudioStatus,
  getBrowserNotificationPermission,
  permissionLabel,
  playNotificationChime,
  requestBrowserNotificationPermission,
  subscribeAudioStatus,
  unlockAudio,
} from '../lib/notifications.js'
import { isMember } from '../lib/account.js'
import AccountsSection from './AccountsSection.jsx'
import BusyButton from './BusyButton.jsx'
import { useConfirm } from './ConfirmDialog.jsx'
import SelfUpdatePanel from './SelfUpdatePanel.jsx'
import DiagnosticsView from './DiagnosticsView.jsx'
import { QUOTA_VIEW_ID, quotaOverviewText, summarizeQuotaOverview } from '../lib/quota-view.js'
import DirectoryPickerModal from './DirectoryPickerModal.jsx'
import EngineLogo from './EngineLogo.jsx'
import { AgentChoice, EngineChoice } from './FormChoice.jsx'
import NumberField from './NumberField.jsx'
import { Switch as ControlSwitch } from './affectui/switch-clean.tsx'
import { formatBytes, loadMapsSummary, logFileRows, storageRows } from '../lib/storage-view.js'
import HarnessMatrix from './HarnessMatrix.jsx'
import MaintenanceStopNotice from './MaintenanceStopNotice.jsx'
import {
  HARNESS_UPDATE_UI,
  harnessFollowNotes,
  harnessRunningTitle,
  harnessState,
  harnessUpdateView,
  isHarnessSelectable,
  harnessVersionLabel,
  nextStepCommand,
  splitHarnessesByInstall,
  statusMeta,
} from '../lib/harness-matrix.js'

const TAB_ICONS = {
  general: OrbitPaletteIcon,
  agents: Cpu,
  projects: FolderGit2,
  memory: OrbitKnowledgeIcon,
  notifications: Bell,
  remote: Globe,
  security: Shield,
  diagnostics: SlidersHorizontal,
}

// Native checkbox semantics for Space, plus the old button's Enter shortcut.
export function Switch({ checked, onChange, disabled = false, label, testId }) {
  return (
    <ControlSwitch
      checked={Boolean(checked)}
      aria-checked={Boolean(checked)}
      aria-label={label}
      disabled={disabled}
      onChange={e => onChange?.(e.target.checked)}
      onKeyDown={e => {
        if (e.key === 'Enter') {
          e.preventDefault()
          if (!e.repeat) e.currentTarget.click()
        }
      }}
      data-testid={testId}
    />
  )
}

/** Quiet inline ⓘ popover that keeps long technical context out of primary setting rows. */
function FieldHint({ text, label = translate('common.description') }) {
  const [open, setOpen] = useState(false)
  const hintPresence = usePresence(open, 125, 'ic-pop-exit')
  const wrapRef = useRef(null)
  useEffect(() => {
    if (!open) return undefined
    const onDown = e => { if (!wrapRef.current?.contains(e.target)) setOpen(false) }
    const onKey = e => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  if (!text) return null
  return (
    <span className="ic-field-hint" ref={wrapRef}>
      <button
        type="button"
        className="ic-field-hint-btn"
        aria-label={translate('settings.help', { label })}
        aria-expanded={open}
        title={text}
        onClick={() => setOpen(v => !v)}
      >
        <Info size={12} strokeWidth={1.8} />
      </button>
      {hintPresence.mounted && (
        <span
          className={`ic-field-hint-pop${hintPresence.closing ? ' is-closing' : ''}`}
          role="tooltip"
          data-testid="field-hint-pop"
          data-presence={hintPresence.closing ? 'closing' : 'open'}
          inert={hintPresence.closing ? true : undefined}
          onAnimationEnd={hintPresence.onAnimationEnd}
        >
          {text}
        </span>
      )}
    </span>
  )
}

// This lives below the radio so that its local palette cannot recolor the label or focus ring.
function PalettePreview({ id }) {
  return (
    <svg className="ic-palette-preview" data-sample={id} viewBox="0 0 140 64" fill="none" aria-hidden="true">
      <rect width="140" height="64" fill="var(--surface-base)" />
      <path d="M0 0h38v64H0z" fill="var(--surface-panel)" />
      <rect x="6" y="8" width="8" height="8" rx="3" fill="var(--accent-block)" />
      <rect x="17" y="10" width="14" height="4" rx="2" fill="var(--text-heading)" opacity=".72" />
      <rect x="5" y="22" width="28" height="10" rx="3" fill="var(--accent-soft)" />
      <path d="M10 27h16" stroke="var(--text-accent)" strokeWidth="3" strokeLinecap="round" />
      <path d="M10 39h13m-13 8h18" stroke="var(--text-secondary)" strokeWidth="3" strokeLinecap="round" opacity=".45" />
      <rect x="48" y="10" width="32" height="5" rx="2.5" fill="var(--text-heading)" />
      <rect x="100" y="8" width="30" height="10" rx="4" fill="var(--accent-block)" />
      {[48, 92].map(x => (
        <g key={x} transform={`translate(${x} 25)`}>
          <rect width="38" height="30" rx="5" fill="var(--surface-raised)" stroke="var(--border-default)" />
          <rect x="5" y="6" width="14" height="5" rx="2" fill="var(--accent-block)" opacity={x === 48 ? 0.9 : 0.32} />
          <path d="M6 17h24M6 23h15" stroke="var(--text-secondary)" strokeWidth="3" strokeLinecap="round" opacity=".4" />
        </g>
      ))}
    </svg>
  )
}

function moveSelection(event) {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  const items = Array.from(event.currentTarget.querySelectorAll('[role="radio"], [role="tab"], [aria-pressed]'))
  const index = items.indexOf(event.target)
  if (index < 0) return
  const steps = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }
  const step = steps[event.key]
  if (!step && event.key !== 'Home' && event.key !== 'End') return
  event.preventDefault()
  const next = event.key === 'Home' ? items[0] : event.key === 'End' ? items.at(-1)
    : items[(index + step + items.length) % items.length]
  next.focus({ preventScroll: true })
  next.click()
}

function SidebarStyles({ motion }) {
  const ink = useSelectionGlide(motion.style)
  const labels = {
    ease: translate('settings.easeLabel'),
    cascade: translate('settings.cascadeLabel'),
    scrub: translate('settings.scrubLabel'),
  }
  return (
    <div className="ic-tab-group ic-set-motion" role="group" aria-label={translate('settings.sidebarMotion')} onKeyDown={moveSelection}>
      {SIDEBAR_STYLES.map(id => (
        <button key={id} type="button" aria-pressed={motion.style === id} data-preview={id}
          className={`ic-tab-btn${motion.style === id ? ' active' : ''}`}
          onClick={() => motion.select(id)}>
          {motion.style === id && <span ref={ink} className="ic-active-surface" aria-hidden="true" />}
          <span className="ic-set-motion-preview" aria-hidden="true"><i /><i /><i /></span>
          {labels[id]}
        </button>
      ))}
    </div>
  )
}

function Section({ title, desc, actions, children, testId }) {
  return (
    <section className="ic-set-section" data-testid={testId}>
      <header className="ic-set-section-head">
        <div className="ic-set-section-titles">
          <h2 className="ic-set-section-title">{title}</h2>
          {desc && <p className="ic-set-section-desc">{desc}</p>}
        </div>
        {actions && <div className="ic-set-section-actions">{actions}</div>}
      </header>
      <div className="ic-set-list">{children}</div>
    </section>
  )
}

function CollapsibleGroup({ title, summary, defaultOpen = false, open: controlledOpen, onToggle, testId, children }) {
  const [innerOpen, setInnerOpen] = useState(defaultOpen)
  const panelId = useId()
  const isControlled = typeof controlledOpen === 'boolean'
  const open = isControlled ? controlledOpen : innerOpen
  const handleToggle = () => {
    const next = !open
    if (!isControlled) setInnerOpen(next)
    onToggle?.(next)
  }
  return (
    <section className={`ic-set-disclosure ${open ? 'is-open' : ''}`} data-testid={testId}>
      <button
        type="button"
        className="ic-set-disclosure-head"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={handleToggle}
      >
        <span className="ic-set-disclosure-left">
          <ChevronRight size={15} className="ic-set-disclosure-chevron" aria-hidden="true" />
          <span className="ic-set-disclosure-title">{title}</span>
        </span>
        {summary && <span className="ic-set-disclosure-summary">{summary}</span>}
      </button>
      {open && <div id={panelId} className="ic-set-disclosure-body">{children}</div>}
    </section>
  )
}

function Row({ title, desc, hint, children, stacked = false, testId }) {
  return (
    <div className={`ic-set-row ${stacked ? 'is-stacked' : ''}`} data-testid={testId}>
      <div className="ic-set-row-text">
        <div className="ic-set-row-title">
          <span>{title}</span>
          {hint && <FieldHint text={hint} label={typeof title === 'string' ? title : translate('settings.setting')} />}
        </div>
        {desc && <div className="ic-set-row-desc">{desc}</div>}
      </div>
      <div className="ic-set-row-control">{children}</div>
    </div>
  )
}

function StorageSection({ notify }) {
  const [data, setData] = useState(null)
  const [busy, setBusy] = useState('')
  const [loadError, setLoadError] = useState('')
  const [preview, setPreview] = useState(null)
  const load = async () => {
    setBusy('load')
    setLoadError('')
    try {
      setData(await rpc('get-storage-stats', {}))
    } catch (err) {
      const msg = String(err?.message || err)
      setLoadError(msg)
      notify?.(msg, 'error')
    } finally {
      setBusy('')
    }
  }
  useEffect(() => { load() }, [])
  const runArchive = async dryRun => {
    setBusy(dryRun ? 'preview' : 'archive')
    try {
      const res = await rpc('run-topic-auto-archive', { dryRun, force: true })
      if (dryRun) setPreview(res)
      else {
        setPreview(null)
        notify?.(translate('settings.archivedIdleTopics', { count: res.archived?.length || 0 }), 'success')
        load()
      }
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setBusy('')
    }
  }
  const storage = data?.storage
  const loadInfo = data?.load
  const rows = storageRows(storage)
  const maint = loadInfo?.maintenance
  const deleted = maint?.retention?.documentsDeleted
  return (
    <div className="ic-set-list" data-testid="settings-storage">
      <Row title={translate('migration.title')} desc={translate('migration.subtitle')}><Migration /></Row>
      {loadError && (
        <div className="ic-set-pad-row ic-storage-error-wrap">
          <div className="ic-diag-state-banner is-error" role="alert" data-testid="storage-error">
            <span className="ic-diag-state-text">{translate('settings.storageErrorLoad', { error: loadError })}</span>
            <button type="button" className="ic-btn ghost sm" disabled={busy === 'load'} onClick={load}>
              {translate('settings.storageRetry')}
            </button>
          </div>
        </div>
      )}
      <Row
        title={translate('settings.databaseAttachments')}
        desc={storage
          ? translate('settings.mainWalAttachmentsTopicsArchived', { first: formatBytes(storage.dbFileBytes), second: formatBytes(storage.walFileBytes), files: storage.attachments?.files ?? 0, fourth: formatBytes(storage.attachments?.bytes), live: storage.topics?.live ?? 0, archived: storage.topics?.archived ?? 0 })
          : translate('messageAttachments.reading')}
      >
        <button type="button" className="ic-btn sm" disabled={busy === 'load'} onClick={load} data-testid="btn-storage-refresh">
          {busy === 'load' ? translate('quota.reading') : translate('agents.refresh')}
        </button>
      </Row>
      {rows.length > 0 && (
        <div className="ic-set-pad-row">
          <div className="ic-diag-table-wrap">
            <table className="ic-storage-table" data-testid="storage-table">
              <thead>
                <tr><th>{translate('settings.table')}</th><th>{translate('settings.rows')}</th><th>{translate('settings.size')}</th></tr>
              </thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.name} data-table={r.name}>
                    <td title={r.name}>{r.label}</td>
                    <td>{r.rows.toLocaleString(localeTag())}</td>
                    <td>{r.bytes == null ? '—' : formatBytes(r.bytes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {storage?.todoColumns && (
        <Row
          title={translate('settings.largeCardFields')}
          desc={translate('settings.diffBuildChatTimeline', { first: formatBytes(storage.todoColumns.diffsBytes), second: formatBytes(storage.todoColumns.buildChatBytes), third: formatBytes(storage.todoColumns.timelineBytes) })}
        />
      )}
      {storage?.logs && (
        <Row
          title={translate('settings.logs')}
          desc={storage.logs.files?.length
            ? translate('settings.filesTotal', { count: storage.logs.files.length, second: formatBytes(storage.logs.totalBytes) })
            : translate('settings.logDirectoryEmpty')}
          hint={storage.logs.dir ? translate('settings.directoryFilesOver50MbRotate', { dir: storage.logs.dir }) : ''}
          stacked
          testId="storage-logs"
        >
          {storage.logs.files?.length > 0 && (
            <div className="ic-diag-table-wrap">
              <table className="ic-storage-table" data-testid="storage-logs-table">
                <thead>
                  <tr><th>{translate('settings.file')}</th><th>{translate('settings.size2')}</th><th>{translate('settings.lastWritten')}</th></tr>
                </thead>
                <tbody>
                  {logFileRows(storage.logs).map(f => (
                    <tr key={f.name}>
                      <td title={f.name}>{f.name}</td>
                      <td>{formatBytes(f.bytes)}</td>
                      <td className="ic-diag-nowrap">{f.mtime ? formatShanghaiTime(f.mtime) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Row>
      )}
      {loadInfo && (
        <Row
          title={translate('settings.kernelLoad')}
          desc={translate('settings.rssHeapUptimeMin', { first: formatBytes(loadInfo.rssBytes), second: formatBytes(loadInfo.heapUsedBytes), third: Math.round((loadInfo.uptimeSec || 0) / 60) })}
          hint={translate('settings.inMemoryTables', { value: loadMapsSummary(loadInfo) })}
        />
      )}
      <Row
        title={translate('settings.dailyMaintenance')}
        desc={maint
          ? translate('settings.lastRunMsTopicsArchived', {
              first: maint.at ? formatShanghaiTime(maint.at) : '—',
              ms: maint.ms ?? '—',
              archived: maint.topicArchive?.archived ?? '—',
              documents: deleted == null
                ? translate('settings.maintenanceDocsMissing')
                : translate('settings.maintenanceDocsCleared', { count: deleted }),
            })
          : translate('settings.topicArchivingAndLogRotationRun')}
      >
        <span className="ic-row ic-storage-actions">
          <button type="button" className="ic-btn sm" disabled={Boolean(busy)} onClick={() => runArchive(true)} data-testid="btn-topic-archive-preview">
            {busy === 'preview' ? translate('settings.checking') : translate('settings.previewArchive')}
          </button>
          {preview && preview.archived?.length > 0 && (
            <button type="button" className="ic-btn sm" disabled={Boolean(busy)} onClick={() => runArchive(false)} data-testid="btn-topic-archive-run">
              {busy === 'archive' ? translate('settings.archiving') : translate('settings.archive', { count: preview.archived.length })}
            </button>
          )}
        </span>
      </Row>
      {maint?.memoryGovernance && (
        <Row
          title={translate('settings.memoryGovernanceStats')}
          desc={maint.memoryGovernance.error
            ? translate('settings.memoryGovernanceStatsError', { error: maint.memoryGovernance.error })
            : translate('settings.memoryGovernanceSummary', {
                approved: maint.memoryGovernance.approved ?? 0,
                total: maint.memoryGovernance.total ?? 0,
                groups: maint.memoryGovernance.duplicateGroups ?? 0,
                entries: maint.memoryGovernance.duplicateEntries ?? 0,
                stale: maint.memoryGovernance.staleCandidates ?? 0,
                invalidScopes: maint.memoryGovernance.invalidScopes ?? 0,
              })}
          testId="storage-memory-governance"
        />
      )}
      {preview && (
        <Row
          title={translate('settings.previewResults')}
          desc={preview.archived?.length
            ? translate('settings.topicsIdleForOverDays', { count: preview.archived.length, days: preview.days, third: preview.archived.slice(0, 5).map(t => translate('settings.quotedTitle', { title: t.title })).join(translate('punctuation.list')), fourth: preview.archived.length > 5 ? translate('settings.andMore') : '' })
            : translate('settings.noEligibleTopicsIdleForOver', { days: preview.days })}
          testId="topic-archive-preview"
        />
      )}
    </div>
  )
}

function NotificationsSection({ settings, savingKeys, saveNow, notify }) {
  const [permission, setPermission] = useState(() => getBrowserNotificationPermission())
  const [audio, setAudio] = useState(() => getAudioStatus())
  const [requesting, setRequesting] = useState(false)

  useEffect(() => {
    const unsubscribe = subscribeAudioStatus(setAudio)
    const recheck = () => {
      setPermission(getBrowserNotificationPermission())
      setAudio(getAudioStatus())
    }
    window.addEventListener('focus', recheck)
    document.addEventListener('visibilitychange', recheck)
    return () => {
      unsubscribe()
      window.removeEventListener('focus', recheck)
      document.removeEventListener('visibilitychange', recheck)
    }
  }, [])

  const handleRequest = async () => {
    setRequesting(true)
    try {
      const next = await requestBrowserNotificationPermission()
      setPermission(next)
      if (next === 'granted') notify?.(translate('settings.desktopNotificationsAllowed'), 'success')
      else notify?.(translate('settings.notificationPermission', { value: permissionLabel(next) }), 'info')
      return next
    } finally {
      setRequesting(false)
    }
  }

  const handleBrowserSwitch = async v => {
    if (v && permission === 'default') await handleRequest()
    await saveNow({ notifyBrowser: v }, v ? translate('settings.desktopNotificationsOn') : translate('settings.desktopNotificationsOff'))
  }

  const handlePreview = () => {
    unlockAudio()
    const ok = playNotificationChime('success')
    setAudio(getAudioStatus())
    if (!ok) notify?.(getAudioStatus() === 'unsupported' ? translate('settings.thisBrowserCannotPlayAlerts') : translate('settings.soundIsLockedClickAgain'), 'info')
  }

  const permTone = permission === 'granted' ? 'success' : permission === 'default' ? 'info' : 'warn'
  return (
    <Section title={translate('settings.notifications')} testId="settings-notify">
      <Row title={translate('settings.inAppAlerts')} desc={translate('settings.showAlertsInTheLowerRight')}>
        <Switch
          checked={settings.notifyPopup !== false}
          disabled={savingKeys.has('notifyPopup')}
          onChange={v => saveNow({ notifyPopup: v }, v ? translate('settings.inAppAlertsOn') : translate('settings.inAppAlertsOff'))}
          label={translate('settings.inAppAlerts2')}
          testId="switch-notify-popup"
        />
      </Row>
      <Row
        title={translate('settings.sound')}
        desc={translate('settings.distinctSoundsForCompletionPendingActions')}
        hint={translate('settings.clickAnywhereOnThePageTo')}
      >
        <div className="ic-notify-control">
          <span className="ic-notify-meta" data-testid="notify-audio-status">{audioStatusLabel(audio)}</span>
          <button type="button" className="ic-btn ghost sm" onClick={handlePreview} data-testid="notify-sound-preview">{translate('settings.preview')}</button>
          <Switch
            checked={settings.notifySound !== false}
            disabled={savingKeys.has('notifySound')}
            onChange={v => saveNow({ notifySound: v }, v ? translate('settings.soundOn') : translate('settings.soundOff'))}
            label={translate('settings.sound')}
            testId="switch-notify-sound"
          />
        </div>
      </Row>
      <Row
        title={translate('settings.desktopNotifications')}
        desc={permission === 'granted' ? translate('settings.notifyWhenThisTabIsIn') : translate('settings.requiresBrowserPermission')}
        hint={desktopPermissionHint(permission)}
      >
        <div className="ic-notify-control">
          {permission !== 'granted' && (
            <span className={`ic-badge ${permTone}`} data-testid="notify-permission-status" data-permission={permission}>
              {permissionLabel(permission)}
            </span>
          )}
          {permission === 'granted' && (
            <span className="ic-notify-meta" data-testid="notify-permission-status" data-permission={permission}>
              {permissionLabel(permission)}
            </span>
          )}
          {permission === 'default' && (
            <button type="button" className="ic-btn sm" onClick={handleRequest} disabled={requesting} data-testid="notify-request-permission">
              {requesting ? translate('settings.requesting') : translate('settings.allow')}
            </button>
          )}
          <Switch
            checked={settings.notifyBrowser === true}
            disabled={savingKeys.has('notifyBrowser') || requesting}
            onChange={handleBrowserSwitch}
            label={translate('settings.desktopNotifications')}
            testId="switch-notify-browser"
          />
        </div>
      </Row>
    </Section>
  )
}

function AuthSection({ auth, several, onAuthChanged, notify }) {
  const [draft, setDraft] = useState(() => authDraftFrom(auth))
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [showCreds, setShowCreds] = useState(() => !auth?.hasPassword)
  const { confirm, confirmDiscard, dialog: confirmDialog } = useConfirm()
  const set = (k, v) => { setDraft(prev => ({ ...prev, [k]: v })); setError('') }
  const enabled = Boolean(auth?.enabled)
  const member = isMember(auth)
  const dirty = hasAuthDraftChanges(draft, auth)
  const expanded = showCreds || dirty || Boolean(error)
  const toggleCredentials = async () => {
    if (expanded) {
      if (dirty && !await confirmDiscard()) return
      setDraft(authDraftFrom(auth))
      setError('')
    }
    setShowCreds(!expanded)
  }
  // #481 On its own: saving the other settings of the page says nothing about this form, nor about ProjectEditor's.
  useHoldPage('settings-auth', dirty)

  const apply = async (opts, okText) => {
    const built = buildAuthPatch(draft, auth, opts)
    if (built.error) { setError(built.error); setShowCreds(true); return }
    if (!Object.keys(built.patch).some(k => k !== 'currentPassword')) { setError(''); return }
    setBusy(opts?.enabled !== undefined ? 'switch' : 'save')
    try {
      const next = await saveAuthSettings(built.patch)
      const { ok: _ok, changed: _changed, ...authState } = next
      onAuthChanged?.(authState)
      setDraft(authDraftFrom(authState))
      setError('')
      notify?.(built.credentialChange && authState.enabled
        ? translate('settings.signInAgainOnOtherDevices', { okText })
        : translate('settings.changesApplied', { okText }), 'success')
    } catch (err) {
      setError(String(err?.message || err))
      setDraft(prev => ({ ...prev, currentPassword: '' }))
    } finally {
      setBusy('')
    }
  }

  const handleLogoutAll = async () => {
    const ok = await confirm({
      title: translate('settings.signOutEverywhere'),
      message: translate(several ? 'account.signOutEverywhere' : 'settings.rotateTheSigningKeyAndSign'),
      confirmLabel: translate('settings.signOutEverywhere2'),
      testId: 'confirm-logout-all',
    })
    if (!ok) return
    setBusy('logout-all')
    try {
      const next = await logoutAllSessions()
      const { ok: _ok, ...authState } = next
      onAuthChanged?.(authState)
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setBusy('')
    }
  }

  return (
    <Section
      title={translate(member ? 'account.mine' : 'settings.loginProtection')}
      actions={auth?.hasPassword ? (
        <button type="button" className="ic-btn ghost sm" disabled={Boolean(busy)} aria-expanded={expanded} onClick={toggleCredentials}>
          {translate(expanded ? 'settings.hideCredentials' : member ? 'account.changePassword' : 'settings.editCredentials')}
        </button>
      ) : null}
      testId="settings-auth"
    >
      {member ? (
        <Row title={auth.username} desc={translate('account.signedInUntil', { value: formatShanghaiTime(auth.expiresAt) })} testId="account-current" />
      ) : <Row
        title={translate('settings.requireLogin')}
        desc={enabled
          ? translate('settings.enabled', { username: auth?.username || '—', second: auth?.expiresAt ? translate('settings.expiry', { value: formatShanghaiTime(auth.expiresAt) }) : '' })
          : (auth?.hasPassword ? translate('settings.offEnablingTakesEffectImmediately') : translate('settings.setAUsernameAndPasswordFirst'))}
        hint={translate('settings.requireLoginForAllDataEndpoints')}
      >
        <Switch
          checked={enabled}
          disabled={Boolean(busy)}
          onChange={v => apply({ enabled: v }, v ? translate('settings.loginEnabled') : translate('settings.loginDisabled'))}
          label={translate('settings.requireLogin')}
          testId="switch-auth-enabled"
        />
      </Row>}
      {expanded && (
        <>
          {!member && <Row title={translate('login.username')}>
            <input
              className="ic-input ic-set-input"
              value={draft.username}
              disabled={Boolean(busy)}
              onChange={e => set('username', e.target.value)}
              autoComplete="username"
              spellCheck={false}
              aria-label={translate('login.username')}
              data-testid="input-auth-username"
            />
          </Row>}
          <Row title={translate('settings.newPassword')} desc={translate('settings.atLeast8CharactersLeaveBlank')} stacked>
            <div className="ic-auth-pw-grid">
              <input
                className="ic-input"
                type="password"
                value={draft.newPassword}
                disabled={Boolean(busy)}
                onChange={e => set('newPassword', e.target.value)}
                autoComplete="new-password"
                placeholder={translate('settings.newPassword')}
                aria-label={translate('settings.newPassword')}
                data-testid="input-auth-new-password"
              />
              <input
                className="ic-input"
                type="password"
                value={draft.confirmPassword}
                disabled={Boolean(busy)}
                onChange={e => set('confirmPassword', e.target.value)}
                autoComplete="new-password"
                placeholder={translate('settings.confirmPassword')}
                aria-label={translate('settings.repeatNewPassword')}
                data-testid="input-auth-confirm-password"
              />
            </div>
          </Row>
          {!member && <Row title={translate('settings.sessionLifetime')}>
            <NumberField value={draft.sessionDays} disabled={Boolean(busy)} onChange={v => set('sessionDays', v)} min={1} max={365} unit={translate('settings.days')} label={translate('settings.sessionLifetime')} testId="input-auth-session-days" />
          </Row>}
          {enabled && (
            <Row title={translate('settings.currentPassword')} desc={member ? '' : translate('settings.requiredToChangeCredentialsOrDisable')}>
              <input
                className="ic-input ic-set-input"
                type="password"
                value={draft.currentPassword}
                disabled={Boolean(busy)}
                onChange={e => set('currentPassword', e.target.value)}
                autoComplete="current-password"
                aria-label={translate('settings.currentPassword')}
                data-testid="input-auth-current-password"
              />
            </Row>
          )}
          {error && <div className="ic-auth-error" role="alert" data-testid="auth-settings-error">{error}</div>}
          <Row title={translate('settings.applyLoginSettings')}>
            <button
              type="button"
              className="ic-btn primary sm"
              disabled={Boolean(busy) || !dirty}
              onClick={() => apply({}, translate('settings.loginSettingsSaved'))}
              data-testid="btn-save-auth"
            >
              <Save size={13} />
              <span>{busy === 'save' ? translate('common.saving') : translate('common.save')}</span>
            </button>
          </Row>
        </>
      )}
      {enabled && (
        <Row title={translate('settings.signOutEverywhere2')} desc={translate(several ? 'account.signOutEverywhere' : 'settings.rotateTheSigningKeyAndInvalidate')}>
          <button
            type="button"
            className="ic-btn sm"
            disabled={Boolean(busy)}
            onClick={handleLogoutAll}
            data-testid="btn-auth-logout-all"
          >
            <LogOut size={13} />
            <span>{busy === 'logout-all' ? translate('confirmDialog.working') : translate('settings.signOutAll')}</span>
          </button>
        </Row>
      )}
      {confirmDialog}
    </Section>
  )
}

function AgentsEnginesTab({ state, drafts, setDraft, savingKeys, saveNow, onStateUpdated, onNavigate, notify }) {
  const agents = state?.agents || []
  const harnesses = state?.harnesses || []
  const [refreshing, setRefreshing] = useState(false)
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [updatingIds, setUpdatingIds] = useState(() => new Set())
  const [probingId, setProbingId] = useState('')
  const { installed, missing } = useMemo(() => splitHarnessesByInstall(harnesses), [harnesses])
  const availableCount = installed.filter(h => harnessState(h) === 'available').length
  const anyUpdating = harnesses.some(h => h?.status?.update?.state === 'updating') || updatingIds.size > 0

  useEffect(() => {
    let active = true
    rpc('check-harness-updates', { force: false }).then(res => {
      if (active && res?.state) onStateUpdated?.(res.state)
    }).catch(() => {})
    return () => { active = false }
  }, [])

  const harnessOptions = harnesses.length > 0
    ? [...installed, ...missing]
    : [{ id: 'hermes-acp', name: 'Hermes ACP' }, { id: 'codex-acp', name: 'Codex ACP' }, { id: 'claude-acp', name: 'Claude Code ACP' }]
  const chiefOptions = agents.some(a => a.id === drafts.chiefAgentId)
    ? agents
    : [...agents, { id: drafts.chiefAgentId, name: translate('settings.currentLeadOutsideTeam') }]

  const handleRefreshAll = async () => {
    setRefreshing(true)
    try {
      const res = await rpc('refresh-harnesses', { force: true })
      if (res?.state) onStateUpdated?.(res.state)
      const count = Array.isArray(res?.models) ? res.models.length : 0
      notify?.(translate('settings.scanCompleteFoundModels', { count }), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setRefreshing(false)
    }
  }

  const handleCheckUpdates = async () => {
    setCheckingUpdates(true)
    try {
      const res = await rpc('check-harness-updates', { force: true })
      if (res?.state) onStateUpdated?.(res.state)
      notify?.(HARNESS_UPDATE_UI.checkToast(res?.harnesses || res?.state?.harnesses || []), 'success')
    } catch (err) {
      notify?.(kernelText(String(err?.message || err)), 'error')
    } finally {
      setCheckingUpdates(false)
    }
  }

  const handleUpdateOne = async id => {
    setUpdatingIds(prev => { const next = new Set(prev); next.add(id); return next })
    try {
      const res = await rpc('update-harness', { id })
      if (res?.state) onStateUpdated?.(res.state)
      notify?.(HARNESS_UPDATE_UI.startedToast(formatHarnessLabel(id, harnesses)), 'success')
    } catch (err) {
      notify?.(kernelText(String(err?.message || err)), 'error')
    } finally {
      setUpdatingIds(prev => { const next = new Set(prev); next.delete(id); return next })
    }
  }

  const handleProbeOne = async id => {
    setProbingId(id)
    try {
      const res = await rpc('probe-harness', { id })
      const st = res?.status || {}
      notify?.(translate('common.labelValue', { label: formatHarnessLabel(id, harnesses), value: st.state === 'available' ? translate('common.available') : (kernelText(st.reason) || statusMeta(st.state).label) }), st.state === 'available' ? 'success' : 'warn')
      const next = await rpc('get-state', {})
      onStateUpdated?.(next)
    } catch (err) {
      notify?.(kernelText(String(err?.message || err)), 'error')
    } finally {
      setProbingId('')
    }
  }

  const handleCopy = async text => {
    const ok = await copyTextSafe(text)
    notify?.(ok ? translate('harnessMatrix.commandCopied') : translate('harnessMatrix.copyFailedSelectTextManually'), ok ? 'success' : 'error')
  }

  const charterLen = String(drafts.charter || '').trim().length

  return (
    <>
      {/* #130: a connection check whose Hermes turn is unconfirmed holds further checks of that engine. */}
      <MaintenanceStopNotice
        items={(state?.maintenanceStopUnconfirmed || []).filter(item => String(item.kind).startsWith('probe:'))}
        onStateUpdated={onStateUpdated}
        notify={notify}
      />
      <Section title={translate('settings.defaults')}>
        <Row title={translate('settings.defaultLead')} desc={translate('settings.coordinatorAssignedToNewTopics')}>
          <AgentChoice
            className="ic-set-identity"
            aria-label={translate('settings.defaultLead')}
            agents={chiefOptions}
            harnesses={harnesses}
            value={drafts.chiefAgentId}
            disabled={savingKeys.has('chiefAgentId')}
            onChange={id => { setDraft('chiefAgentId', id); saveNow({ chiefAgentId: id }, translate('settings.defaultLeadUpdated')) }}
            data-testid="select-chief-agent"
          />
        </Row>
        <Row title={translate('settings.defaultEngine')} desc={translate('settings.localCliUsedForNewAgents')}>
          <EngineChoice
            className="ic-set-identity"
            aria-label={translate('settings.defaultEngine')}
            value={drafts.defaultHarness}
            disabled={savingKeys.has('defaultHarness')}
            onChange={id => { setDraft('defaultHarness', id); saveNow({ defaultHarness: id }, translate('settings.defaultEngineUpdated')) }}
            data-testid="select-default-harness"
            engines={harnessOptions}
            selectable={h => isHarnessSelectable(h, drafts.defaultHarness)}
            iconTestId="settings-default-engine-icon"
          />
        </Row>
        <Row title={translate('settings.rolesModelFallbacks')} desc={translate('settings.editPromptsPrimaryModelsAndFallback')}>
          <button type="button" className="ic-btn sm" onClick={() => onNavigate?.('agents')} data-testid="settings-open-agents">
            <span>{translate('settings.manageAgents')}</span>
            <ChevronRight size={14} />
          </button>
        </Row>
      </Section>

      <Section
        title={translate('settings.installedEngines')}
        desc={installed.length ? translate('settings.foundLocalClisReadyAfterLogin', { count: installed.length, availableCount }) : translate('settings.noSupportedClisDetected')}
        actions={(
          <div className="ic-engine-toolbar-actions">
            <button
              type="button"
              className="ic-btn sm"
              disabled={checkingUpdates || refreshing || anyUpdating}
              onClick={handleCheckUpdates}
              data-testid="btn-check-harness-updates"
            >
              <ArrowUpCircle size={13} className={checkingUpdates ? 'ic-spin' : ''} />
              <span>{checkingUpdates ? HARNESS_UPDATE_UI.checkingUpdates : HARNESS_UPDATE_UI.checkUpdates}</span>
            </button>
            <button
              type="button"
              className="ic-btn sm"
              disabled={refreshing || Boolean(probingId)}
              onClick={handleRefreshAll}
              data-testid="btn-refresh-harnesses"
            >
              <RefreshCw size={13} className={refreshing ? 'ic-spin' : ''} />
              <span>{refreshing ? translate('knowledge.scanning') : translate('settings.rescan')}</span>
            </button>
          </div>
        )}
        testId="settings-installed-harnesses"
      >
        {installed.length === 0 && (
          <div className="ic-set-empty">{translate('settings.expandMissingEnginesToCopyInstall')}</div>
        )}
        {installed.map(h => {
          const st = harnessState(h)
          const meta = statusMeta(st)
          const label = formatHarnessLabel(h.id, harnesses)
          const version = harnessVersionLabel(h)
          const followNotes = harnessFollowNotes(h)
          const upd = harnessUpdateView(h)
          const modelCount = Number(h.status?.modelCount || 0)
          const busy = probingId === h.id || Boolean(h.status?.probing)
          const rowUpdating = upd?.state === 'updating' || updatingIds.has(h.id)
          const next = nextStepCommand(h)
          return (
            <div key={h.id} className="ic-engine-row" data-testid={`engine-row-${h.id}`} data-state={st} data-update-state={upd?.state || ''}>
              <span className={`ic-engine-dot is-${st}${busy || rowUpdating ? ' is-probing' : ''}`} aria-hidden="true" />
              <EngineLogo harnessId={h.id} engine={h.engine} vendor={h.vendor} name={label} size={26} />
              <div className="ic-engine-main">
                <div className="ic-engine-title">
                  <span>{label}</span>
                  {version && <span className="ic-engine-ver ic-mono" title={harnessRunningTitle(h) || undefined}>{version}</span>}
                  {upd?.latestLabel && (
                    <span className="ic-engine-ver-latest ic-mono" data-testid={`engine-latest-${h.id}`}>
                      {upd.latestLabel}
                    </span>
                  )}
                  <span className={`ic-badge ${meta.tone}`}>{busy ? translate('settings.scanning') : meta.label}</span>
                  {upd?.badge && (
                    <span
                      className={`ic-badge ${upd.badge.tone}`}
                      data-testid={`engine-update-badge-${h.id}`}
                      data-update-state={upd.state}
                      title={upd.badge.title || undefined}
                    >
                      {upd.badge.text}
                    </span>
                  )}
                  {modelCount > 0 && <span className="ic-engine-models">{modelCount} {translate('settings.models')}</span>}
                </div>
                {upd?.detail && (
                  <div className={`ic-engine-sub ic-engine-update-detail${upd.detail.tone ? ` is-${upd.detail.tone}` : ''}`} data-testid={`engine-update-note-${h.id}`} title={upd.detail.title}>
                    <span>{upd.detail.text}</span>
                    {upd.detail.outputTail && (
                      <details className="ic-engine-update-log">
                        <summary>{HARNESS_UPDATE_UI.viewOutput}</summary>
                        <pre className="ic-mono">{upd.detail.outputTail}</pre>
                      </details>
                    )}
                  </div>
                )}
                {upd?.manualCommand && (
                  <div className="ic-engine-sub ic-engine-manual-cmd">
                    <code className="ic-mono" data-testid={`engine-manual-cmd-${h.id}`}>{upd.manualCommand.text}</code>
                    <button
                      type="button"
                      className="ic-btn ghost sm"
                      onClick={() => handleCopy(upd.manualCommand.text)}
                      aria-label={translate('harnessMatrix.copyCommand', { kind: upd.manualCommand.kind })}
                      title={translate('harnessMatrix.copyCommand', { kind: upd.manualCommand.kind })}
                      data-testid={`engine-manual-copy-${h.id}`}
                    >
                      <Copy size={12} />
                    </button>
                  </div>
                )}
                {followNotes.map(n => (
                  <div key={n.key} className="ic-engine-sub ic-hint" data-testid={`engine-follow-${h.id}-${n.key}`} title={n.title}>
                    <span className={`ic-badge ${n.tone}`}>{n.badge}</span>
                    <span>{n.text}</span>
                  </div>
                ))}
                {next && (
                  <div className="ic-engine-sub">
                    <code className="ic-mono">{next.text}</code>
                    <button type="button" className="ic-btn ghost sm" onClick={() => handleCopy(next.text)} aria-label={translate('harnessMatrix.copyCommand', { kind: next.kind })}>
                      <Copy size={12} />
                    </button>
                  </div>
                )}
                {!next && h.status?.reason && st !== 'available' && (
                  <div className="ic-engine-sub ic-hint" title={kernelText(h.status.reason)}>{kernelText(h.status.reason)}</div>
                )}
              </div>
              <div className="ic-engine-actions">
                {upd?.button && (
                  <button
                    type="button"
                    className={`ic-btn sm ${upd.button.primary ? 'primary' : 'ghost'}`}
                    disabled={upd.button.disabled || rowUpdating || checkingUpdates || busy}
                    aria-busy={rowUpdating || undefined}
                    onClick={() => handleUpdateOne(h.id)}
                    title={upd.button.title}
                    data-testid={`engine-update-btn-${h.id}`}
                  >
                    {rowUpdating ? <RefreshCw size={12} className="ic-spin" /> : <ArrowUpCircle size={12} />}
                    <span>{upd.button.label}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="ic-btn ghost sm"
                  disabled={Boolean(probingId) || refreshing || rowUpdating}
                  onClick={() => handleProbeOne(h.id)}
                  title={translate('settings.checkWithASingleSession')}
                >
                  <RefreshCw size={12} className={busy ? 'ic-spin' : ''} />
                  <span>{busy ? translate('settings.testing') : translate('settings.test')}</span>
                </button>
              </div>
            </div>
          )
        })}
      </Section>

      {missing.length > 0 && (
        <CollapsibleGroup
          title={translate('settings.missingEngines', { count: missing.length })}
          summary={translate('settings.viewInstallCommands')}
          testId="settings-missing-harnesses"
        >
          <div className="ic-set-list">
            {missing.map(h => {
              const next = nextStepCommand(h)
              const label = formatHarnessLabel(h.id, harnesses)
              return (
                <div key={h.id} className="ic-engine-row is-missing" data-testid={`engine-row-${h.id}`} data-state="not-installed">
                  <span className="ic-engine-dot is-not-installed" aria-hidden="true" />
                  <EngineLogo harnessId={h.id} engine={h.engine} vendor={h.vendor} name={label} size={24} missing />
                  <div className="ic-engine-main">
                    <div className="ic-engine-title">
                      <span>{label}</span>
                      <span className="ic-engine-models">{translate('settings.notInstalled')}</span>
                    </div>
                    {next && (
                      <div className="ic-engine-sub">
                        <code className="ic-mono">{next.text}</code>
                      </div>
                    )}
                  </div>
                  <div className="ic-engine-actions">
                    {h.status?.canProbePackage && (
                      <button type="button" className="ic-btn ghost sm" disabled={Boolean(probingId) || refreshing}
                        title={translate('settings.downloadOnDemandViaNpxAnd')} onClick={() => handleProbeOne(h.id)}>
                        {probingId === h.id ? translate('harnessMatrix.checking') : translate('harnessMatrix.testViaNpx')}
                      </button>
                    )}
                    {next && (
                      <button type="button" className="ic-btn ghost sm" onClick={() => handleCopy(next.text)} title={translate('settings.copyInstallCommand')} aria-label={translate('settings.copyInstallCommand2', { value: label })}>
                        <Copy size={12} />
                        <span>{translate('common.copy')}</span>
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </CollapsibleGroup>
      )}

      <CollapsibleGroup
        title={translate('settings.leadInstructions')}
        summary={charterLen > 0 ? translate('settings.characters', { charterLen }) : translate('settings.notSet')}
        defaultOpen={false}
        testId="settings-charter-group"
      >
        <div className="ic-set-list">
          <Row title={translate('settings.standingInstructions')} desc={translate('settings.guidelinesForSplittingTasksAndAccepting')} stacked>
            <textarea
              className="ic-textarea"
              rows={5}
              value={drafts.charter}
              onChange={e => setDraft('charter', e.target.value)}
              placeholder={translate('settings.eGOneTaskPerCard')}
              aria-label={translate('settings.leadInstructions')}
              data-testid="input-charter"
            />
          </Row>
        </div>
      </CollapsibleGroup>
    </>
  )
}

function ProjectEditor({ project, agents, onSaved, onOpenFullEdit, onCancel, notify }) {
  const [draft, setDraft] = useState(() => ({
    displayName: project.displayName || project.name || '',
    defaultBranch: project.defaultBranch || 'main',
    testCommand: project.testCommand || '',
    testTimeoutSec: project.testTimeoutSec ? String(project.testTimeoutSec) : '',
    ownerAgentId: project.ownerAgentId || '',
    reviewerAgentId: project.reviewerAgentId || '',
  }))
  const [opened] = useState(draft)
  const [pendingAvatarFile, setPendingAvatarFile] = useState(null)
  const [pendingAvatarReset, setPendingAvatarReset] = useState(false)
  useHoldPage(`project-editor:${project.id}`, isChanged(draft, opened) || Boolean(pendingAvatarFile) || pendingAvatarReset)
  const [avatarError, setAvatarError] = useState('')
  const [saving, setSaving] = useState(false)
  const [removing, setRemoving] = useState(false)
  const { confirm, dialog: confirmDialog } = useConfirm()
  const set = (k, v) => setDraft(prev => ({ ...prev, [k]: v }))
  const builders = agents.filter(a => a.role !== 'chief')
  const projectLabel = project.displayName || project.name

  const handleSave = async () => {
    setSaving(true)
    setAvatarError('')
    try {
      let res = null
      let avatarUpdated = null
      if (pendingAvatarFile) {
        avatarUpdated = await uploadProjectAvatar(project.id, pendingAvatarFile)
        setPendingAvatarFile(null)
      }
      const nextDisplayName = draft.displayName.trim() || project.name
      const nextDefaultBranch = draft.defaultBranch.trim() || 'main'
      const nextTestCommand = draft.testCommand.trim()
      const nextTimeout = String(draft.testTimeoutSec || '').trim() ? Number(draft.testTimeoutSec) : 0
      const fieldsChanged = (
        nextDisplayName !== (project.displayName || project.name)
        || nextDefaultBranch !== (project.defaultBranch || 'main')
        || nextTestCommand !== (project.testCommand || '')
        || nextTimeout !== (project.testTimeoutSec || 0)
        || draft.ownerAgentId !== (project.ownerAgentId || '')
        || draft.reviewerAgentId !== (project.reviewerAgentId || '')
      )
      if (fieldsChanged || (!pendingAvatarFile && !pendingAvatarReset)) {
        res = await rpc('update-project', {
          id: project.id,
          displayName: nextDisplayName,
          defaultBranch: nextDefaultBranch,
          testCommand: nextTestCommand,
          testTimeoutSec: nextTimeout,
          ownerAgentId: draft.ownerAgentId,
          reviewerAgentId: draft.reviewerAgentId,
        })
      }
      if (pendingAvatarReset && !pendingAvatarFile) {
        avatarUpdated = await resetProjectAvatar(project.id)
      }
      if (!res?.state || (pendingAvatarReset && !pendingAvatarFile)) {
        const state = await rpc('get-state', {})
        res = { project: avatarUpdated?.project || res?.project || project, state }
      }
      setPendingAvatarFile(null)
      setPendingAvatarReset(false)
      onSaved?.(res)
      notify?.(translate('settings.projectSettingsSaved'), 'success')
    } catch (err) {
      const msg = String(err?.message || err)
      if (pendingAvatarFile || pendingAvatarReset) setAvatarError(msg)
      notify?.(msg, 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    setRemoving(true)
    try {
      const { preview } = await rpc('delete-project', { id: project.id, dryRun: true })
      const deleteGuard = projectDeleteGuard(projectLabel, preview)
      const ok = await confirm({
        title: deleteGuard.confirmTitle,
        message: deleteGuard.confirmMessage,
        confirmLabel: translate('settings.confirmRemoval'),
        testId: `project-delete-confirm-${project.id}`,
      })
      if (!ok) {
        setRemoving(false)
        return
      }
      const res = await rpc('delete-project', { id: project.id })
      onSaved?.(res)
      notify?.(projectDeletedNotice(projectLabel, res), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
      setRemoving(false)
    }
  }

  return (
    <div className="ic-project-editor" data-testid={`project-editor-${project.id}`}>
      <ProjectAvatarPicker
        project={{ ...project, displayName: draft.displayName.trim() || project.name }}
        pendingFile={pendingAvatarFile}
        pendingReset={pendingAvatarReset}
        disabled={saving || removing}
        error={avatarError}
        onSelectFile={file => {
          setPendingAvatarFile(file)
          setPendingAvatarReset(false)
          setAvatarError('')
        }}
        onReset={() => {
          setPendingAvatarFile(null)
          setPendingAvatarReset(true)
          setAvatarError('')
        }}
        onCancelPending={() => {
          setPendingAvatarFile(null)
          setPendingAvatarReset(false)
          setAvatarError('')
        }}
        onError={msg => {
          setAvatarError(msg)
          if (msg) notify?.(msg, 'error')
        }}
        testIdPrefix={`project-avatar-${project.id}`}
      />
      <div className="ic-project-editor-grid" inert={saving || removing || undefined}>
        <label className="ic-field">
          <span className="ic-label">{translate('project.displayName')}</span>
          <input className="ic-input" value={draft.displayName} onChange={e => set('displayName', e.target.value)} />
        </label>
        <label className="ic-field">
          <span className="ic-label">{translate('guide.defaultBranch')}</span>
          <input className="ic-input ic-mono" value={draft.defaultBranch} onChange={e => set('defaultBranch', e.target.value)} />
        </label>
        <label className="ic-field ic-project-editor-wide">
          <span className="ic-label">{translate('guide.testCommand')}</span>
          <input
            className="ic-input ic-mono"
            value={draft.testCommand}
            onChange={e => set('testCommand', e.target.value)}
            placeholder={translate('settings.eGNpmTestBlankTo')}
          />
        </label>
        <div className="ic-field">
          <label className="ic-label" htmlFor={`project-timeout-${project.id}`}>{translate('settings.testTimeoutS')}</label>
          <NumberField id={`project-timeout-${project.id}`} testId={`project-timeout-${project.id}`}
            size="lg" min={30} max={3600} value={draft.testTimeoutSec} onChange={v => set('testTimeoutSec', v)}
            placeholder={translate('settings.globalDefaultIfBlank')} allowEmpty />
        </div>
        <div className="ic-field">
          <label className="ic-label" htmlFor={`project-owner-${project.id}`}>{translate('settings.owner')}</label>
          <AgentChoice id={`project-owner-${project.id}`} agents={builders} auto={translate('settings.autoSelect')}
            value={draft.ownerAgentId} onChange={id => set('ownerAgentId', id)} aria-label={translate('settings.owner')} />
        </div>
        <div className="ic-field">
          <label className="ic-label" htmlFor={`project-reviewer-${project.id}`}>{translate('settings.reviewer')}</label>
          <AgentChoice id={`project-reviewer-${project.id}`} agents={builders} auto={translate('settings.autoSelect')}
            value={draft.reviewerAgentId} onChange={id => set('reviewerAgentId', id)} aria-label={translate('settings.reviewer')} />
        </div>
      </div>
      <div className="ic-project-editor-foot">
        <button
          type="button"
          className="ic-btn ghost sm ic-danger-text"
          disabled={saving || removing}
          onClick={handleDelete}
          data-testid={`btn-delete-project-${project.id}`}
        >
          <Trash2 size={13} />
          <span>{translate('settings.removeProject')}</span>
        </button>
        <span className="ic-spacer" />
        <button type="button" className="ic-btn ghost sm" disabled={saving || removing} onClick={() => onOpenFullEdit?.(project)}>
          {translate('settings.moreSettings')}
        </button>
        <button type="button" className="ic-btn sm" disabled={saving || removing} onClick={onCancel}>{translate('common.collapse')}</button>
        <BusyButton className="primary sm" busy={saving} disabled={removing} icon={Save} label={translate('common.save')} busyLabel={translate('common.saving')} onClick={handleSave} data-testid={`btn-save-project-${project.id}`} />
      </div>
      {confirmDialog}
    </div>
  )
}

const PROJECT_SWITCHES = [
  { key: 'autoDispatch', get title() { return translate('settings.autoDispatch') }, get desc() { return translate('settings.startNewCardsWhenReady') }, getter: p => p.autoDispatch !== false },
  { key: 'autoAnswerRoutine', get title() { return translate('settings.autoAnswerRoutineQuestions') }, get desc() { return translate('settings.letTheLeadAnswerRoutineRequests') }, getter: p => Boolean(p.autoAnswerRoutine) },
  { key: 'autoReviewAfterGate', get title() { return translate('settings.autoReviewAfterGate') }, get desc() { return translate('settings.autoReviewAfterGateDesc') }, getter: p => Boolean(p.autoReviewAfterGate) },
  { key: 'autoReworkOnChangesRequested', get title() { return translate('settings.autoReworkOnChangesRequested') }, get desc() { return translate('settings.autoReworkOnChangesRequestedDesc') }, getter: p => Boolean(p.autoReworkOnChangesRequested) },
  { key: 'autoMergeAfterReview', get title() { return translate('settings.mergeAfterApproval') }, get desc() { return translate('settings.mergeIntoTheDefaultBranchAfter') }, getter: p => Boolean(p.autoMergeAfterReview) },
  { key: 'requireHumanForDeploy', get title() { return translate('settings.manualDeploymentApproval') }, get desc() { return translate('settings.requireYourConfirmationBeforeDeployment') }, getter: p => p.requireHumanForDeploy !== false },
  { key: 'requireUiConfirm', get title() { return translate('settings.requireUiConfirmation') }, get desc() { return translate('settings.requireUiConfirmationDesc') }, getter: p => Boolean(p.requireUiConfirm) },
]

function ProjectsTab({ member, state, drafts, setDraft, onOpenPicker, onAddProject, onEditProject, onStateUpdated, notify, editorDirty }) {
  const projects = state?.projects || []
  const agents = state?.agents || []
  const todos = state?.todos || []
  const [editingId, setEditingId] = useState('')
  const [switching, setSwitching] = useState(false)
  const { confirmDiscard, dialog } = useConfirm()
  const editProject = async id => {
    if (editorDirty && !await confirmDiscard()) return
    setEditingId(id)
  }

  const applyResult = res => {
    if (res?.state) onStateUpdated?.(res.state)
  }

  const toggleProject = async (project, key, value) => {
    if (switching) return
    setSwitching(true)
    try {
      const res = await rpc('update-project', { id: project.id, [key]: value })
      applyResult(res)
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setSwitching(false)
    }
  }

  return (
    <>
      {!member && <Section title={translate('settings.importDirectory')}>
        <Row title={translate('settings.defaultCloneDirectory')} desc={translate('settings.defaultDestinationForGithubImports')}>
          <div className="ic-input-row ic-set-dir-row">
            <input
              className="ic-input ic-mono"
              value={drafts.defaultCloneRoot}
              onChange={e => setDraft('defaultCloneRoot', e.target.value)}
              placeholder="~/projects"
              aria-label={translate('settings.defaultCloneDirectory')}
              data-testid="input-default-clone-root"
            />
            <button type="button" className="ic-btn sm" onClick={onOpenPicker}>
              <FolderOpen size={13} />
              <span>{translate('project.browse')}</span>
            </button>
          </div>
        </Row>
      </Section>}

      <Section
        title={translate('settings.projects', { count: projects.length })}
        actions={(
          <button type="button" className="ic-btn primary sm" onClick={onAddProject} data-testid="settings-add-project">
            <Plus size={14} />
            <span>{translate('project.create')}</span>
          </button>
        )}
        testId="settings-projects-list"
      >
        {projects.length === 0 && (
          <div className="ic-set-empty">{translate('settings.noLinkedProjectsSelectNewProject')}</div>
        )}
        {projects.map(p => {
          const cardCount = state?.todoCounts?.byProject?.[p.id]?.total ?? todos.filter(t => t.projectId === p.id).length
          const editing = editingId === p.id
          return (
            <div key={p.id} className={`ic-project-row is-compact ${editing ? 'is-editing' : ''}`} data-testid={`settings-project-${p.id}`}>
              <div className="ic-project-row-main">
                <ProjectAvatar project={p} size="sm" />
                <div className="ic-project-row-text">
                  <div className="ic-project-row-title">
                    <span className="ic-project-row-name">{p.displayName || p.name}</span>
                    <ProjectGithubBadge project={p} interactive />
                    {p.mode === 'workspace'
                      ? <span className="ic-badge info">{translate('settings.folder')}</span>
                      : (p.defaultBranch && <span className="ic-badge ic-mono">{p.defaultBranch}</span>)}
                    <span className="ic-project-row-count">{cardCount} {translate('settings.cards')}</span>
                  </div>
                  <div className="ic-project-row-path ic-mono" title={p.repoPath || ''}>{p.repoPath || translate('settings.noPathSet')}</div>
                </div>
                <button
                  type="button"
                  className={`ic-btn sm ${editing ? 'ic-btn-soft-active' : 'ghost'}`}
                  onClick={() => editProject(editing ? '' : p.id)}
                  aria-expanded={editing}
                  data-testid={`btn-edit-project-${p.id}`}
                >
                  <span>{editing ? translate('common.collapse') : translate('settings.manage')}</span>
                  {editing ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                </button>
              </div>
              {editing && (
                <div className="ic-project-drawer">
                  <div className="ic-project-switches">
                    {PROJECT_SWITCHES.map(sw => (
                      <div key={sw.key} className="ic-project-switch">
                        <div className="ic-set-row-text">
                          <div className="ic-set-row-title">{sw.title}</div>
                          <div className="ic-set-row-desc">{sw.desc}</div>
                        </div>
                        <Switch
                          checked={sw.getter(p)}
                          disabled={switching}
                          onChange={v => toggleProject(p, sw.key, v)}
                          label={translate('common.labelValue', { label: p.displayName || p.name, value: sw.title })}
                          testId={`switch-project-${sw.key}-${p.id}`}
                        />
                      </div>
                    ))}
                  </div>
                  <ProjectEditor
                    project={p}
                    agents={agents}
                    onSaved={res => { applyResult(res); setEditingId('') }}
                    onOpenFullEdit={onEditProject}
                    onCancel={() => editProject('')}
                    notify={notify}
                  />
                </div>
              )}
            </div>
          )
        })}
      </Section>
      {dialog}
    </>
  )
}

function QuotaSummaryRow({ onOpen }) {
  const [overview, setOverview] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let cancelled = false
    rpc('list-quota-providers', {})
      .then(res => { if (!cancelled) setOverview(summarizeQuotaOverview(res?.providers || [])) })
      .catch(err => { if (!cancelled) setError(String(err?.message || err)) })
    return () => { cancelled = true }
  }, [])
  const text = error ? translate('settings.cannotLoadQuota', { error }) : overview ? quotaOverviewText(overview) : translate('settings.loadingQuota')
  return (
    <Section title={translate('nav.quota')} testId="settings-quota-summary">
      <Row title={text} desc={translate('settings.manageMonitorsRefreshDataAndView')} testId="settings-quota-summary-row">
        <button type="button" className="ic-btn sm" onClick={onOpen} data-testid="settings-open-quota">
          <span>{translate('quotaStrip.openQuotaUsage')}</span>
          <ChevronRight size={14} />
        </button>
      </Row>
    </Section>
  )
}

const NO_EDGES = { left: false, right: false }
const stripEdges = (prev, { scrollLeft, clientWidth, scrollWidth }) => {
  const next = computeAdvNavEdges({ scrollLeft, clientWidth, scrollWidth })
  return prev.left === next.left && prev.right === next.right ? prev : next
}

/** Scrolls a horizontal strip, and nothing around it, until the item is `edgePad` clear of the strip's ends. */
function revealInStrip(strip, item, { instant, edgePad } = {}) {
  const { scrollLeft, clientWidth, scrollWidth } = strip
  const itemRect = item.getBoundingClientRect()
  const itemLeft = itemRect.left - strip.getBoundingClientRect().left + scrollLeft
  const nextLeft = computeAdvNavScrollLeft({ scrollLeft, clientWidth, scrollWidth, itemLeft, itemWidth: itemRect.width, edgePad })
  if (Math.abs(nextLeft - scrollLeft) < 1) return
  strip.scrollTo({ left: nextLeft, behavior: instant || isReducedMotion() ? 'auto' : 'smooth' })
}

/** How high the next section must be for a strip that rests at the top of the page to stay there; 0 while it does not. */
function roomUnderStrip(scroller, strip) {
  const under = strip.offsetHeight + parseFloat(getComputedStyle(strip.parentElement).rowGap)
  const next = strip.nextElementSibling.getBoundingClientRect().top - scroller.getBoundingClientRect().top
  return next > under + 1 ? 0 : scroller.clientHeight - under - parseFloat(getComputedStyle(scroller).paddingBottom)
}

export default function SettingsView({
  state,
  activeProject,
  tidyScope,
  onOpenMemories,
  phone = false,
  updates,
  selfUpdate,
  focus = null,
  themePref,
  sidebarMotion,
  activeTab: controlledTab,
  onChangeTab,
  onConfirmSectionChange,
  onChangeTheme,
  palette,
  onChangePalette,
  uiScale = UI_SCALE_DEFAULT,
  onChangeUiScale,
  onStateUpdated,
  onAddProject,
  onEditProject,
  onNavigate,
  onOpenTopic,
  onOpenOnboarding,
  notify,
  auth = null,
  onAuthChanged,
  onDirtyChange,
}) {
  const settings = state?.settings || {}
  const harnesses = state?.harnesses || []
  const member = isMember(auth)
  const tabs = settingsTabs(member)
  const [localTab, setLocalTab] = useState(() => normalizeSettingsTab(controlledTab, member))
  const activeTab = controlledTab ? normalizeSettingsTab(controlledTab, member) : localTab
  const isAdvanced = activeTab === SETTINGS_ADVANCED_TAB.id
  const [lastPrimaryTab, setLastPrimaryTab] = useState(() => {
    const init = normalizeSettingsTab(controlledTab, member)
    return init === SETTINGS_ADVANCED_TAB.id ? 'general' : init
  })
  useEffect(() => {
    if (activeTab !== SETTINGS_ADVANCED_TAB.id) setLastPrimaryTab(activeTab)
  }, [activeTab])
  // On a phone a section that is short, or still loading, must not pull the tabs down from the top of the page.
  const [panelRoom, setPanelRoom] = useState(0)
  const [editorCount, setEditorCount] = useState(0)
  const editing = editorCount > 0
  const selectTab = useCallback(async (next, fromFooter = false) => {
    const normalized = normalizeSettingsTab(next, member)
    if (editing && normalized !== activeTab && !await onConfirmSectionChange()) return false
    if (phone && tabStripRef.current) setPanelRoom(roomUnderStrip(scrollRef.current, tabStripRef.current.parentElement))
    if (activeTab !== SETTINGS_ADVANCED_TAB.id && normalized === SETTINGS_ADVANCED_TAB.id) {
      setLastPrimaryTab(activeTab)
      openedFromRef.current = { top: scrollRef.current.scrollTop, fromFooter }
    }
    setLocalTab(normalized)
    onChangeTab?.(normalized)
    return true
  }, [activeTab, member, onChangeTab, onConfirmSectionChange, editing, phone])
  const exitAdvanced = useCallback(() => {
    selectTab(lastPrimaryTab || 'general')
  }, [lastPrimaryTab, selectTab])

  const base = useMemo(() => draftsFromSettings(settings), [settings])
  const baseRef = useRef(base)
  const pendingDraft = useRef(null)
  const [drafts, setDrafts] = useState(base)
  useEffect(() => {
    const previous = baseRef.current
    const submitting = pendingDraft.current
    setDrafts(prev => {
      const next = { ...prev }
      for (const k of Object.keys(base)) {
        if (!submitting?.has(k) && String(prev[k]) === String(previous[k])) next[k] = base[k]
      }
      return next
    })
    baseRef.current = base
  }, [base])
  const editedHosts = useRef(null)
  const setDraft = (k, v) => {
    if (k === 'allowedHosts') editedHosts.current = v === base.allowedHosts ? null : editedHosts.current ?? base.allowedHosts
    setDrafts(prev => ({ ...prev, [k]: v }))
  }
  const dirtyKeys = diffDraftKeys(drafts, base)
  const [notificationDirty, setNotificationDirty] = useState(false)
  const dirtyTabs = new Set(dirtyKeys.map(draftTab))
  if (notificationDirty) dirtyTabs.add('notifications')
  if (editing) dirtyTabs.add(activeTab)
  const hasDirty = dirtyKeys.length > 0 || notificationDirty || editing
  useLayoutEffect(() => {
    onDirtyChange?.(hasDirty, editing)
  }, [hasDirty, editing, onDirtyChange])
  useEffect(() => () => { onDirtyChange?.(false) }, [onDirtyChange])
  useEffect(() => {
    if (focus) document.querySelector(`[data-testid="${focus.id}"]`)?.scrollIntoView({ block: 'center' })
  }, [focus])

  const [retentionInfo, setRetentionInfo] = useState(null)
  const [manualResult, setManualResult] = useState(null)
  const retentionRequest = useRef(0)
  const [saving, setSaving] = useState(false)
  const [savingKeys, setSavingKeys] = useState(() => new Set())
  const inFlight = useRef(new Set())
  const writeQueue = useRef(Promise.resolve())
  const [cleaning, setCleaning] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const scrollRef = useRef(null)
  const advNavRef = useRef(null)
  const advNavTrackRef = useRef(null)
  const jumpLockRef = useRef(null)
  const [activeAdvSection, setActiveAdvSection] = useState('overview')
  const activeAdvSectionRef = useRef(activeAdvSection)
  activeAdvSectionRef.current = activeAdvSection
  const [advNavEdges, setAdvNavEdges] = useState(NO_EDGES)
  const [thresholdsOpen, setThresholdsOpen] = useState(false)
  const [matrixOpen, setMatrixOpen] = useState(false)
  const [storageOpen, setStorageOpen] = useState(false)

  const syncAdvNavEdges = useCallback(() => {
    const track = advNavTrackRef.current
    if (track) setAdvNavEdges(prev => stripEdges(prev, track))
  }, [])

  const revealAdvNavItem = useCallback((secId, { instant = false } = {}) => {
    const track = advNavTrackRef.current
    if (!track || !secId) return
    const link = track.querySelector(`[data-testid="adv-nav-${secId}"]`)
    if (link) revealInStrip(track, link, { instant })
    syncAdvNavEdges()
  }, [syncAdvNavEdges])

  // On a phone the section tabs are one strip that stays at the top of the page and scrolls sideways (#472).
  const tabStripRef = useRef(null)
  const tabInk = useSelectionGlide(activeTab)
  const themeInk = useSelectionGlide(activeTab === 'general' ? themePref : null)
  const [finding, setFinding] = useState(false)
  const markSection = useCallback(target => {
    const anchor = target?.closest('.ic-adv-group')?.id
    const section = anchor && SETTINGS_ADV_SECTIONS.find(sec => sec.anchor === anchor)
    if (section) setActiveAdvSection(section.id)
  }, [])
  const jumpToSetting = useSettingsJump(scrollRef, activeTab, markSection)
  const chooseSetting = async row => {
    if (!await selectTab(row.tab)) return
    jumpLockRef.current = null
    if (row.tab === SETTINGS_ADVANCED_TAB.id) {
      if (row.target === 'row-harness-matrix') setMatrixOpen(true)
      else if (row.target === 'settings-storage-group') setStorageOpen(true)
      else if (row.target?.startsWith('input-') || row.target?.startsWith('switch-')) setThresholdsOpen(true)
    }
    jumpToSetting(row)
  }
  const [tabEdges, setTabEdges] = useState(NO_EDGES)
  const syncTabEdges = () => setTabEdges(prev => stripEdges(prev, tabStripRef.current))
  useEffect(() => {
    if (!phone || isAdvanced) return undefined
    const strip = tabStripRef.current
    const fit = () => {
      // In the middle, so the tabs on both sides of it can be seen and tapped.
      revealInStrip(strip, strip.querySelector('[aria-selected="true"]'), { edgePad: strip.clientWidth })
      setTabEdges(prev => stripEdges(prev, strip))
    }
    const watch = new ResizeObserver(fit)
    watch.observe(strip)
    watch.observe(strip.firstElementChild)
    return () => watch.disconnect()
  }, [phone, isAdvanced, activeTab])

  // There 高级与诊断 is a page of its own: it opens at its back button and leads back to where it was opened.
  const openedFromRef = useRef({ top: 0, fromFooter: false })
  const advancedEntry = useRef(null)
  const advancedFooter = useRef(null)
  const advancedBack = useRef(null)
  const wasAdvancedRef = useRef(isAdvanced)
  useLayoutEffect(() => {
    if (wasAdvancedRef.current === isAdvanced) return
    wasAdvancedRef.current = isAdvanced
    const { top, fromFooter } = openedFromRef.current
    scrollRef.current.scrollTop = isAdvanced ? 0 : top
    // Both sides replace the navigation. Restore the actual entry point
    // without taking focus away from a dialog or another active control.
    if (document.activeElement === document.body) {
      const target = isAdvanced ? advancedBack : fromFooter ? advancedFooter : advancedEntry
      target.current?.focus({ preventScroll: true })
    }
  }, [phone, isAdvanced])

  const measureAdvJump = useCallback(anchorId => {
    const scroller = scrollRef.current
    const target = document.getElementById(anchorId)
    if (!scroller || !target) return null
    const { scrollTop } = scroller
    const wantTop = computeAdvJumpTop({
      targetTop: target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scrollTop,
      marginTop: parseFloat(getComputedStyle(target).scrollMarginTop) || 0,
      maxScroll: scroller.scrollHeight - scroller.clientHeight,
    })
    return { scrollTop, wantTop }
  }, [])

  useEffect(() => {
    if (!isAdvanced) return undefined
    setActiveAdvSection('overview')
    jumpLockRef.current = null
    const scroller = scrollRef.current
    if (!scroller) return undefined
    let raf = 0
    let flightTimer = 0
    // #390 Keep the clicked section in place and highlighted while late data above it (storage stats) changes
    // the layout. Returns false once nothing is pinned, so the highlight follows the scroll position again.
    const holdJump = () => {
      const jump = jumpLockRef.current
      if (!jump) return false
      window.clearTimeout(flightTimer)
      const now = performance.now()
      const at = measureAdvJump(jump.anchor)
      const step = at ? stepAdvJump(jump, { now, ...at }) : 'release'
      if (step === 'release') {
        jumpLockRef.current = null
        return false
      }
      if (step === 'landed') {
        jump.landed = true
        return true
      }
      if (step === 'realign') {
        jump.wantTop = at.wantTop
        jump.flightUntil = now + ADV_JUMP_FLIGHT_MS
        scroller.scrollTo({ top: at.wantTop, behavior: jump.landed || jump.reduced ? 'auto' : 'smooth' })
      }
      // Something else may stop the animation without a further scroll event, so look once more afterwards.
      if (jump.wantTop != null) flightTimer = window.setTimeout(syncActive, Math.max(0, jump.flightUntil - now))
      return true
    }
    const syncActive = () => {
      if (holdJump()) return
      // A search result is centered, while a section link aligns to the top.
      if (scroller.querySelector('[data-setting-found]')) return
      const scrollerRect = scroller.getBoundingClientRect()
      const navBottom = advNavRef.current ? advNavRef.current.getBoundingClientRect().bottom : scrollerRect.top + 56
      const topOffset = navBottom + 40
      let current = SETTINGS_ADV_SECTIONS[0].id
      for (const sec of SETTINGS_ADV_SECTIONS) {
        const el = document.getElementById(sec.anchor)
        if (!el) continue
        if (el.getBoundingClientRect().top <= topOffset) current = sec.id
      }
      const atBottom = scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2
      if (atBottom) {
        const lastSec = SETTINGS_ADV_SECTIONS[SETTINGS_ADV_SECTIONS.length - 1]
        const lastEl = document.getElementById(lastSec.anchor)
        if (lastEl && lastEl.getBoundingClientRect().top < scrollerRect.bottom) {
          current = lastSec.id
        }
      }
      setActiveAdvSection(prev => (prev === current ? prev : current))
    }
    const onScroll = () => {
      if (!raf) raf = window.requestAnimationFrame(() => { raf = 0; syncActive() })
    }
    const releaseJumpLock = () => {
      jumpLockRef.current = null
    }
    // Runs after layout and before paint, so a realign is never visible as a jump.
    let ro = null
    if (typeof ResizeObserver === 'function' && scroller.firstElementChild) {
      ro = new ResizeObserver(() => { if (jumpLockRef.current) syncActive() })
      ro.observe(scroller.firstElementChild)
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    scroller.addEventListener('scrollend', syncActive, { passive: true })
    for (const type of ['wheel', 'touchstart', 'pointerdown']) scroller.addEventListener(type, releaseJumpLock, { passive: true })
    window.addEventListener('keydown', releaseJumpLock)
    return () => {
      ro?.disconnect()
      scroller.removeEventListener('scroll', onScroll)
      scroller.removeEventListener('scrollend', syncActive)
      for (const type of ['wheel', 'touchstart', 'pointerdown']) scroller.removeEventListener(type, releaseJumpLock)
      window.removeEventListener('keydown', releaseJumpLock)
      window.clearTimeout(flightTimer)
      if (raf) window.cancelAnimationFrame(raf)
    }
  }, [isAdvanced, measureAdvJump])

  useEffect(() => {
    if (!isAdvanced) return undefined
    const track = advNavTrackRef.current
    if (!track) return undefined
    const onResize = () => {
      syncAdvNavEdges()
      revealAdvNavItem(activeAdvSectionRef.current, { instant: true })
    }
    syncAdvNavEdges()
    let ro = null
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(onResize)
      ro.observe(track)
      for (const link of track.querySelectorAll('a.ic-adv-nav-link')) ro.observe(link)
    }
    window.addEventListener('resize', onResize, { passive: true })
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', onResize)
    }
  }, [isAdvanced, syncAdvNavEdges, revealAdvNavItem])

  useEffect(() => {
    if (!isAdvanced) return undefined
    const raf = window.requestAnimationFrame(() => {
      revealAdvNavItem(activeAdvSection)
    })
    return () => window.cancelAnimationFrame(raf)
  }, [isAdvanced, activeAdvSection, revealAdvNavItem])

  const jumpAdvSection = useCallback((secId, anchorId) => {
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
    const jump = { anchor: anchorId, reduced, wantTop: null, landed: false, flightUntil: 0, until: performance.now() + ADV_JUMP_HOLD_MS }
    jumpLockRef.current = jump
    setActiveAdvSection(secId)
    revealAdvNavItem(secId)
    if (secId === 'config' && !thresholdsOpen && !matrixOpen) setThresholdsOpen(true)
    if (secId === 'storage') setStorageOpen(true)
    const scrollToTarget = () => {
      const target = document.getElementById(anchorId)
      jump.wantTop = measureAdvJump(anchorId)?.wantTop ?? null
      jump.flightUntil = performance.now() + ADV_JUMP_FLIGHT_MS
      target?.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' })
    }
    window.requestAnimationFrame(scrollToTarget)
  }, [thresholdsOpen, matrixOpen, revealAdvNavItem, measureAdvJump])

  useBackLayer(isAdvanced, LAYER.detail, exitAdvanced)
  useEffect(() => {
    if (!isAdvanced) return undefined
    const onKey = e => {
      if (e.key !== 'Escape' || e.defaultPrevented || pickerOpen) return
      const tag = e.target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return
      e.preventDefault()
      exitAdvanced()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isAdvanced, pickerOpen, exitAdvanced])

  useEffect(() => {
    if (activeTab !== 'security' || member) return
    const request = ++retentionRequest.current
    rpc('get-retention-status', {}).then(info => {
      if (request === retentionRequest.current) setRetentionInfo(info)
    }).catch(() => {
      if (request === retentionRequest.current) notify?.(translate('settings.maintenanceUnavailable'), 'error')
    })
    return () => { retentionRequest.current++ }
  }, [activeTab])

  // Each write returns a full state snapshot. Keep the snapshots in user
  // order, while protecting each pending control independently.
  const writeSettings = patch => {
    const request = writeQueue.current.then(() => rpc('save-settings', patch))
    writeQueue.current = request.catch(() => {})
    return request
  }

  const saveNow = async (patch, okText) => {
    const key = Object.keys(patch)[0] || ''
    if (inFlight.current.has(key)) return
    inFlight.current.add(key)
    setSavingKeys(new Set(inFlight.current))
    try {
      const res = await writeSettings(patch)
      if (res.state) onStateUpdated?.(res.state)
      if (okText) notify?.(okText, 'success')
    } catch (err) {
      setDrafts(prev => rollbackDrafts(prev, patch, baseRef.current))
      notify?.(String(err?.message || err), 'error')
    } finally {
      inFlight.current.delete(key)
      setSavingKeys(new Set(inFlight.current))
      // The database write can succeed even if the response snapshot fails.
      if (key === 'updateCheckEnabled') await updates.sync()
    }
  }

  const handleSaveDrafts = async () => {
    if (dirtyKeys.length === 0 || pendingDraft.current) return
    pendingDraft.current = new Set(savedDraftKeys(dirtyKeys))
    setSaving(true)
    try {
      const patch = buildSettingsPatch(drafts, dirtyKeys)
      if (dirtyKeys.includes('allowedHosts')) patch.expectedAllowedHosts = editedHosts.current ?? base.allowedHosts
      const res = await writeSettings(patch)
      if (dirtyKeys.includes('allowedHosts')) editedHosts.current = null
      const stored = res.state?.settings || res.settings
      baseRef.current = syncDraftsAfterSave(baseRef.current, dirtyKeys, stored)
      if (res.state) onStateUpdated?.(res.state)
      setDrafts(prev => syncDraftsAfterSave(prev, dirtyKeys, stored, drafts))
      notify?.(translate('settings.settingsSaved'), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      pendingDraft.current = null
      setSaving(false)
    }
  }

  const handleRetentionCleanup = async () => {
    setCleaning(true)
    setManualResult(null)
    try {
      const days = Math.max(1, Math.min(365, Number(drafts.retentionDays) || 30))
      const res = await rpc('run-retention-cleanup', { retentionDays: days })
      setManualResult(res)
      notify?.(translate('settings.archivedCardsClearedLogsAndAttachments', { archivedTodos: res.archivedTodos || 0, cardsArchived: res.cardsArchived || 0, wakeDeleted: res.wakeDeleted || 0, documentsDeleted: res.documentsDeleted || 0, attachmentsDeleted: res.attachmentsDeleted || 0 }), 'success')
      const request = ++retentionRequest.current
      const next = await rpc('get-retention-status', {})
      if (request === retentionRequest.current) setRetentionInfo(next)
      const st = await rpc('get-state', {})
      onStateUpdated?.(st)
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setCleaning(false)
    }
  }

  useSavebarRoom(scrollRef, phone && dirtyKeys.length > 0)

  const currentTab = isAdvanced
    ? SETTINGS_ADVANCED_TAB
    : (tabs.find(t => t.id === activeTab) || tabs[0])
  const prevPrimaryLabel = (tabs.find(t => t.id === lastPrimaryTab) || tabs[0]).label
  const updateSection = (
    <UpdateSection updates={updates} selfUpdate={selfUpdate} version={state.version} saving={savingKeys.has('updateCheckEnabled')}
      onOpenTopic={onOpenTopic} notify={notify} onChange={value => saveNow({ updateCheckEnabled: value })} />
  )

  const tabTrackRef = useRef({ tab: activeTab, switched: false })
  if (tabTrackRef.current.tab !== activeTab) {
    tabTrackRef.current = { tab: activeTab, switched: true }
  }
  const settingsTabAnim = tabTrackRef.current.switched

  return (
    <div className={`ic-page-scroll ic-settings-scroll${isAdvanced ? ' ic-adv-scroll' : ''}`} ref={scrollRef}>
      <div className={`ic-page-inner ic-settings-inner ic-settings-minimal${isAdvanced ? ' is-advanced' : ''}`}>
        {isAdvanced ? (
          <>
            <div className="ic-settings-subhead" data-testid="settings-advanced-header">
              <div className="ic-settings-subhead-bar">
                <button
                  ref={advancedBack}
                  type="button"
                  className="ic-btn ghost sm ic-settings-back-btn"
                  onClick={exitAdvanced}
                  data-testid="btn-settings-back-from-advanced"
                >
                  <ArrowLeft size={14} aria-hidden="true" />
                  <span>{translate('settings.backToSettings')}</span>
                </button>
                <nav className="ic-settings-crumb" aria-label={translate('agents.currentLocation')}>
                  <button type="button" className="ic-settings-crumb-link" onClick={exitAdvanced}>
                    {translate('settings.settings')} {prevPrimaryLabel}
                  </button>
                  <ChevronRight size={12} aria-hidden="true" />
                  <span aria-current="page">{SETTINGS_ADVANCED_TAB.label}</span>
                </nav>
                <SettingsFindButton compact onClick={() => setFinding(true)} />
              </div>
              <h1 className="ic-page-title">{SETTINGS_ADVANCED_TAB.label}</h1>
              <div className="ic-hint">{currentTab.desc}</div>
            </div>
            <nav
              ref={advNavRef}
              className={`ic-adv-nav${advNavEdges.left ? ' has-more-left' : ''}${advNavEdges.right ? ' has-more-right' : ''}`}
              aria-label={translate('settings.advJumpNavLabel')}
              data-testid="settings-adv-nav"
            >
              <div
                ref={advNavTrackRef}
                className="ic-adv-nav-track"
                onScroll={syncAdvNavEdges}
                data-testid="settings-adv-nav-track"
              >
                {SETTINGS_ADV_SECTIONS.map(sec => (
                  <a
                    key={sec.id}
                    href={`#${sec.anchor}`}
                    className={`ic-adv-nav-link${activeAdvSection === sec.id ? ' is-active' : ''}`}
                    aria-current={activeAdvSection === sec.id ? 'location' : undefined}
                    data-testid={`adv-nav-${sec.id}`}
                    onFocus={() => window.requestAnimationFrame(() => revealAdvNavItem(sec.id))}
                    onClick={e => {
                      e.preventDefault()
                      jumpAdvSection(sec.id, sec.anchor)
                    }}
                  >
                    {sec.label}
                  </a>
                ))}
              </div>
            </nav>
          </>
        ) : (
          <>
            <div className="ic-settings-head ic-page-head-text">
              <div>
                <h1 className="ic-page-title">{translate('nav.settings')}</h1>
                <div className="ic-hint">{currentTab.desc}</div>
              </div>
              {!phone && <SettingsFindButton onClick={() => setFinding(true)} />}
            </div>

            <div className="ic-settings-nav-dock">
              {phone && <SettingsFindButton compact onClick={() => setFinding(true)} />}
              <div
                ref={tabStripRef}
                className={`ic-settings-nav-bar${tabEdges.left ? ' has-more-left' : ''}${tabEdges.right ? ' has-more-right' : ''}`}
                onScroll={syncTabEdges}
                onFocus={e => {
                  // The browser leaves a tab that is cut off at the edge where it is.
                  if (phone && e.target.matches(':focus-visible')) revealInStrip(e.currentTarget, e.target)
                }}
              >
                <div className="ic-tab-group ic-settings-tabs" role="tablist" aria-label={translate('settings.settingsSections')} onKeyDown={moveSelection}>
                  {tabs.map(t => {
                    const Icon = TAB_ICONS[t.id] || Activity
                    return (
                      <button
                        key={t.id}
                        type="button"
                        role="tab"
                        aria-selected={activeTab === t.id}
                        tabIndex={activeTab === t.id ? 0 : -1}
                        aria-controls={activeTab === t.id ? 'settings-panel-' + t.id : undefined}
                        data-unsaved={dirtyTabs.has(t.id) || undefined}
                        aria-description={dirtyTabs.has(t.id) ? translate('settings.pendingHere') : undefined}
                        className={`ic-tab-btn ${activeTab === t.id ? 'active' : ''}`}
                        onClick={() => selectTab(t.id)}
                        data-testid={`settings-tab-${t.id}`}
                      >
                        {activeTab === t.id && <span ref={tabInk} className="ic-active-surface" aria-hidden="true" />}
                        <Icon size={14} />
                        <span>{t.label}</span>
                      </button>
                    )
                  })}
                </div>
                {!member && <button
                  ref={advancedEntry}
                  type="button"
                  className="ic-btn ghost sm ic-settings-adv-tab"
                  data-unsaved={dirtyTabs.has(SETTINGS_ADVANCED_TAB.id) || undefined}
                  aria-description={dirtyTabs.has(SETTINGS_ADVANCED_TAB.id) ? translate('settings.pendingHere') : undefined}
                  onClick={() => selectTab(SETTINGS_ADVANCED_TAB.id)}
                  data-testid={`settings-tab-${SETTINGS_ADVANCED_TAB.id}`}
                >
                  <SlidersHorizontal size={13} />
                  <span>{SETTINGS_ADVANCED_TAB.label}</span>
                  <ChevronRight size={13} aria-hidden="true" />
                </button>}
              </div>
            </div>
          </>
        )}

        {/* The channel form owns its draft. Keep it outside the keyed panel when editing the linked address. */}
        {(activeTab === 'notifications' || notificationDirty) && (
          <div hidden={activeTab !== 'notifications'} data-settings-panel={activeTab === 'notifications' ? activeTab : undefined}
            id="settings-panel-notifications" role="tabpanel" aria-label={translate('push.tab')}
            className={activeTab === 'notifications' && settingsTabAnim ? 'ic-tab-panel-anim' : undefined}
            style={phone ? { minHeight: panelRoom } : undefined}>
            <NotificationSettings onRemote={() => selectTab('remote')} Switch={Switch} notify={notify} onDirtyChange={setNotificationDirty} />
          </div>
        )}

        <DraftCount.Provider value={setEditorCount}>
        {activeTab !== 'notifications' && <div key={activeTab} className={settingsTabAnim ? 'ic-tab-panel-anim' : undefined} data-settings-panel={activeTab}
          id={'settings-panel-' + activeTab} role={isAdvanced ? 'region' : 'tabpanel'} aria-label={currentTab.label}
          style={phone && !isAdvanced ? { minHeight: panelRoom } : undefined}>
        {activeTab === 'general' && (
          <>
            <Section title={translate('settings.appearance')}>
              <Row title={translate('locale.label')}>
                <LanguageSwitch />
              </Row>
              <Row title={translate('settings.theme')}>
                <div className="ic-tab-group ic-set-theme" role="radiogroup" aria-label={translate('settings.theme')} onKeyDown={moveSelection}>
                  {[
                    { id: 'system', label: translate('settings.system'), Icon: Monitor },
                    { id: 'light', label: translate('settings.light'), Icon: LampSunIcon },
                    { id: 'dark', label: translate('settings.dark'), Icon: LampMoonIcon },
                  ].map(({ id, label, Icon }) => (
                    <button
                      key={id}
                      type="button"
                      role="radio"
                      aria-checked={themePref === id}
                      tabIndex={themePref === id ? 0 : -1}
                      className={`ic-tab-btn ${themePref === id ? 'active' : ''}`}
                      onClick={e => onChangeTheme?.(id, e)}
                      data-testid={`theme-${id}`}
                    >
                      {themePref === id && <span ref={themeInk} className="ic-active-surface" aria-hidden="true" />}
                      <Icon size={13} />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              </Row>
              {!phone && (
                <Row title={translate('settings.sidebarMotion')} testId="sidebar-motion"
                  desc={{
                    ease: translate('settings.sidebarEase'),
                    cascade: translate('settings.sidebarCascade'),
                    scrub: translate('settings.sidebarScrub'),
                  }[sidebarMotion.style]}>
                  <SidebarStyles motion={sidebarMotion} />
                  <button type="button" className="ic-btn sm" disabled={sidebarMotion.isDefault}
                    onClick={sidebarMotion.reset} data-testid="sidebar-width-reset">
                    <Undo2 size={14} aria-hidden="true" />
                    {translate('settings.resetSidebarWidth')}
                  </button>
                </Row>
              )}
              <Row
                title={translate('settings.colorPalette')}
                desc={translate('settings.allPalettesSupportLightAndDark', { count: PALETTES.length })}
                stacked
                testId="settings-palette-row"
              >
                <div className="ic-palette-strip" role="radiogroup" aria-label={translate('settings.colorPalette')} onKeyDown={moveSelection}>
                  {PALETTES.map(p => {
                    const selected = normalizePalette(palette) === p.id
                    return (
                      <button
                        key={p.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        tabIndex={selected ? 0 : -1}
                        className={`ic-palette-pill ${selected ? 'is-selected' : ''}`}
                        title={`${p.label} · ${p.note || p.source || ''}`}
                        onClick={() => {
                          if (selected) return
                          onChangePalette?.(p.id)
                          notify?.(translate('app.switchedPaletteTo', { label: p.label }), 'success')
                        }}
                        data-testid={`palette-${p.id}`}
                        data-palette-id={p.id}
                      >
                        <PalettePreview id={p.id} />
                        <span className="ic-palette-pill-label">
                          {p.label}
                          {selected && <Check size={14} strokeWidth={2.5} aria-hidden="true" />}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </Row>
              {!phone && (
                <Row title={translate('settings.displayScale')} desc={translate('settings.displayScaleDesc')} stacked testId="settings-ui-scale-row">
                  <div className="ic-scale-controls">
                    <div className="ic-tab-group" role="radiogroup" aria-label={translate('settings.displayScale')}>
                      {UI_SCALE_PRESETS.map(({ value, label }) => (
                        <button
                          key={value}
                          type="button"
                          role="radio"
                          aria-checked={uiScale === value}
                          className={`ic-tab-btn ${uiScale === value ? 'active' : ''}`}
                          onClick={() => onChangeUiScale?.(value)}
                          data-testid={`ui-scale-${value}`}
                        >
                          <span>{translate('settings.displayScalePreset', { value, label })}</span>
                        </button>
                      ))}
                    </div>
                    <div className="ic-scale-stepper" role="group" aria-label={translate('settings.displayScaleStep', { step: UI_SCALE_STEP })}>
                      <button
                        type="button"
                        className="ic-btn icon sm ghost"
                        disabled={uiScale <= UI_SCALE_MIN}
                        onClick={() => onChangeUiScale?.(uiScale - UI_SCALE_STEP)}
                        aria-label={translate('settings.displayScaleSmaller')}
                        title={translate('settings.displayScaleSmaller')}
                        data-testid="ui-scale-down"
                      >
                        <Minus size={13} />
                      </button>
                      <output className="ic-scale-value" data-testid="ui-scale-value">{uiScale}%</output>
                      <button
                        type="button"
                        className="ic-btn icon sm ghost"
                        disabled={uiScale >= UI_SCALE_MAX}
                        onClick={() => onChangeUiScale?.(uiScale + UI_SCALE_STEP)}
                        aria-label={translate('settings.displayScaleLarger')}
                        title={translate('settings.displayScaleLarger')}
                        data-testid="ui-scale-up"
                      >
                        <Plus size={13} />
                      </button>
                    </div>
                    {uiScale !== UI_SCALE_DEFAULT && (
                      <button type="button" className="ic-btn sm ghost" onClick={() => onChangeUiScale?.(UI_SCALE_DEFAULT)} data-testid="ui-scale-reset">
                        {translate('settings.displayScaleReset', { value: UI_SCALE_DEFAULT })}
                      </button>
                    )}
                  </div>
                </Row>
              )}
            </Section>

            {!member && <>
            {updateSection}

            <Section title={translate('settings.chatDefaults')}>
              <Row
                title={translate('settings.enableAutoForNewTopics')}
                desc={translate('settings.wakeTheLeadWhenACard')}
                hint={translate('settings.onlyAffectsNewTopicsToggleIndividual')}
              >
                <Switch
                  checked={settings.newTopicAutopilotDefault !== false}
                  disabled={savingKeys.has('newTopicAutopilotDefault')}
                  onChange={v => saveNow({ newTopicAutopilotDefault: v }, v ? translate('settings.autoOnForNewTopics') : translate('settings.autoOffForNewTopics'))}
                  label={translate('settings.enableAutoForNewTopics')}
                  testId="switch-new-topic-autopilot-default"
                />
              </Row>
              <Row
                title={translate('settings.chiefVisualBlocks')}
                desc={translate('settings.chiefVisualBlocksDesc')}
                hint={translate('settings.chiefVisualBlocksHint')}
              >
                <Switch
                  checked={settings.chiefVisualBlocksEnabled !== false}
                  disabled={savingKeys.has('chiefVisualBlocksEnabled')}
                  onChange={v => saveNow({ chiefVisualBlocksEnabled: v }, v ? translate('settings.chiefVisualBlocksOn') : translate('settings.chiefVisualBlocksOff'))}
                  label={translate('settings.chiefVisualBlocks')}
                  testId="switch-chief-visual-blocks"
                />
              </Row>
            </Section>

            {/* #146 The only way back into the setup guide once it is complete (it no longer sits in the top bar). */}
            <Section title={translate('settings.onboardingSection')} testId="settings-onboarding-section">
              <Row
                title={translate('settings.reopenOnboarding')}
                desc={translate('settings.reopenOnboardingDesc')}
                testId="settings-onboarding-row"
              >
                <button
                  type="button"
                  className="ic-btn sm"
                  onClick={() => onOpenOnboarding?.()}
                  data-testid="settings-reopen-onboarding"
                >
                  <Compass size={13} />
                  <span>{translate('settings.openOnboarding')}</span>
                </button>
              </Row>
            </Section>

            <NotificationsSection settings={settings} savingKeys={savingKeys} saveNow={saveNow} notify={notify} />

            <div className="ic-settings-footer-link">
              <button
                ref={advancedFooter}
                type="button"
                className="ic-btn ghost sm"
                onClick={() => selectTab('diagnostics', true)}
                data-testid="settings-open-diagnostics"
              >
                <SlidersHorizontal size={13} />
                <span>{translate('settings.advancedDiagnosticsLimitsCapabilitiesStorageAnd')}</span>
                <ChevronRight size={13} />
              </button>
            </div>
            </>}
          </>
        )}

        {activeTab === 'agents' && (
          <AgentsEnginesTab
            state={state}
            drafts={drafts}
            setDraft={setDraft}
            savingKeys={savingKeys}
            saveNow={saveNow}
            onStateUpdated={onStateUpdated}
            onNavigate={onNavigate}
            notify={notify}
          />
        )}

        {activeTab === 'projects' && (
          <ProjectsTab
            member={member}
            editorDirty={editing}
            state={state}
            drafts={drafts}
            setDraft={setDraft}
            onOpenPicker={() => setPickerOpen(true)}
            onAddProject={onAddProject}
            onEditProject={onEditProject}
            onStateUpdated={onStateUpdated}
            notify={notify}
          />
        )}

        {activeTab === 'memory' && <MemorySettings state={state} activeProject={activeProject} tidyScope={tidyScope} Switch={Switch}
          onOpenMemories={onOpenMemories} notify={notify} onStateUpdated={onStateUpdated} />}

        {activeTab === 'remote' && (
          <RemoteAccessSettings Switch={Switch} notify={notify} onSecurity={() => selectTab('security')}
            hosts={drafts.allowedHosts} setHosts={value => setDraft('allowedHosts', value)} />
        )}

        {activeTab === 'security' && (
          <>
            {auth && <AuthSection auth={auth} several={typeof state?.accountId === 'string'} onAuthChanged={onAuthChanged} notify={notify} />}
            {!member && <>
            {auth && <AccountsSection Section={Section} Row={Row} enabled={auth.enabled} onStateUpdated={onStateUpdated} notify={notify} />}
            <Section title={translate('settings.dataArchives')}>
              <Row
                title={translate('settings.dataRetention')}
                desc={retentionInfo
                  ? translate('settings.wakeLogsAttachments', { wakeLogCount: retentionInfo.wakeLogCount ?? '—', documentCount: retentionInfo.documentCount ?? '—', attachmentCount: retentionInfo.attachmentCount ?? '—' })
                  : translate('settings.archiveCompletedCardsAndRemoveExpired')}
              >
                <div className="ic-notify-control">
                  <NumberField value={drafts.retentionDays} onChange={v => setDraft('retentionDays', v)} min={1} max={365} unit={translate('settings.days')} label={translate('settings.retention')} testId="input-retention-days" />
                  <BusyButton className="ghost sm" busy={cleaning} icon={Trash2} label={translate('settings.cleanNow')}
                    busyLabel={translate('settings.cleaning')} onClick={handleRetentionCleanup} data-testid="btn-retention-cleanup" />
                </div>
              </Row>
              {manualResult && <ManualResult result={manualResult} />}
              {retentionInfo && <>
                <DailyDocumentRetention report={retentionInfo.lastDailyRetention} daily={retentionInfo.dailyMaintenance} />
                <MaintenanceSpace key={manualResult?.cutoff || 0} daily={retentionInfo.dailyMaintenance} disabled={cleaning} />
              </>}
              <Row
                title={translate('settings.archiveIdleTopics')}
                desc={translate('settings.archivedTopicsKeepTheirDataRestore')}
                hint={translate('settings.aDailyCheckArchivesIdleUnpinned')}
              >
                <Switch
                  checked={settings.topicAutoArchive !== false}
                  disabled={savingKeys.has('topicAutoArchive')}
                  onChange={v => saveNow({ topicAutoArchive: v }, v ? translate('settings.autoArchiveEnabled') : translate('settings.archiveOff'))}
                  label={translate('settings.autoArchiveTopics')}
                  testId="switch-topic-auto-archive"
                />
              </Row>
              {settings.topicAutoArchive !== false && (
                <Row title={translate('settings.archiveAfterDays')}>
                  <NumberField value={drafts.topicAutoArchiveDays} onChange={v => setDraft('topicAutoArchiveDays', v)} min={1} max={365} unit={translate('settings.days')} label={translate('settings.idleDays')} testId="input-topic-auto-archive-days" />
                </Row>
              )}
            </Section>

            <button type="button" data-testid="remote-link" className="ic-btn ghost ic-ra-link" onClick={() => selectTab('remote')}>
              <Globe size={15} />{translate('remote.securityLink')}<ChevronRight size={14} />
            </button>
            </>}
          </>
        )}

        {activeTab === 'diagnostics' && (
          <div className="ic-adv-stack" data-testid="settings-advanced-stack">
            <section id="adv-overview" className="ic-adv-group" data-testid="adv-section-overview">
              <div className="ic-adv-group-eyebrow">{translate('settings.advOverviewEyebrow')}</div>
              <div className="ic-adv-section-stack">
                {updateSection}
                <QuotaSummaryRow onOpen={() => onNavigate?.(QUOTA_VIEW_ID)} />
              </div>
            </section>

            <section id="adv-config" className="ic-adv-group" data-testid="adv-section-config">
              <div className="ic-adv-group-eyebrow">{translate('settings.advConfigEyebrow')}</div>
              <div className="ic-adv-disclosures">
                <CollapsibleGroup
                  title={translate('settings.limitsSafeguards')}
                  summary={translate('settings.concurrencyContext', { maxConcurrentBuilds: drafts.maxConcurrentBuilds, contextWarnPercent: drafts.contextWarnPercent })}
                  open={thresholdsOpen}
                  onToggle={setThresholdsOpen}
                  testId="settings-advanced-thresholds"
                >
                  <div className="ic-set-list">
                    <div className="ic-set-subhead">{translate('settings.advThresholdsSubLimits')}</div>
                    <Row title={translate('settings.concurrentBuilds')} desc={translate('settings.extraCardsWaitInTheQueue')}>
                      <NumberField value={drafts.maxConcurrentBuilds} onChange={v => setDraft('maxConcurrentBuilds', v)} min={1} max={16} unit={translate('settings.cardUnit')} label={translate('settings.concurrentBuilds')} testId="input-max-concurrent-builds" />
                    </Row>
                    <Row title={translate('settings.contextWarning')} desc={translate('settings.promptToCompactManuallyOrSwitch')}>
                      <NumberField value={drafts.contextWarnPercent} onChange={v => setDraft('contextWarnPercent', v)} min={10} max={99} unit="%" label={translate('settings.contextWarning')} testId="input-context-warn-percent" />
                    </Row>
                    <Row title={translate('settings.leadReplyCharacterLimit')} desc={translate('settings.suggestMovingDetailsToADocument')}>
                      <NumberField value={drafts.chiefReplyMaxChars} onChange={v => setDraft('chiefReplyMaxChars', v)} min={MIN_CHIEF_REPLY_MAX_CHARS} max={MAX_CHIEF_REPLY_MAX_CHARS} unit={translate('chat.chars')} label={translate('settings.leadReplyCharacterLimit')} testId="input-chief-reply-max-chars" />
                    </Row>
                    <Row title={translate('settings.defaultTestTimeout')} desc={translate('settings.timeLimitPerTestRunProjects')}>
                      <NumberField value={drafts.testGateTimeoutSec} onChange={v => setDraft('testGateTimeoutSec', v)} min={30} max={3600} unit={translate('settings.sec')} label={translate('settings.defaultTestTimeout')} testId="input-test-gate-timeout-sec" />
                    </Row>
                    <div className="ic-set-subhead">{translate('settings.advThresholdsSubGuards')}</div>
                    <Row title={translate('settings.memoryInjection')} desc={translate('settings.includeApprovedProjectMemoriesForThe')}>
                      <Switch
                        checked={settings.memoryEnabled !== false}
                        disabled={savingKeys.has('memoryEnabled')}
                        onChange={v => saveNow({ memoryEnabled: v }, v ? translate('settings.memoryInjectionEnabled') : translate('settings.memoryInjectionDisabled'))}
                        label={translate('settings.memoryInjection')}
                        testId="switch-memory-enabled"
                      />
                    </Row>
                    <Row title={translate('settings.confirmUnreviewedMerges')} desc={translate('settings.codeWithoutIndependentApprovalCannotMerge')}>
                      <Switch
                        checked={settings.confirmUnreviewedMerge !== false}
                        disabled={savingKeys.has('confirmUnreviewedMerge')}
                        onChange={v => saveNow({ confirmUnreviewedMerge: v }, v ? translate('settings.unreviewedMergesRequireConfirmation') : translate('settings.unreviewedMergeConfirmationDisabled'))}
                        label={translate('settings.confirmUnreviewedMerges')}
                        testId="switch-confirm-unreviewed-merge"
                      />
                    </Row>
                    <Row title={translate('settings.stallRecovery')} desc={translate('settings.warnAfterInactivityThenStopAnd')}>
                      <Switch
                        checked={settings.buildStallWatchdog !== false}
                        disabled={savingKeys.has('buildStallWatchdog')}
                        onChange={v => saveNow({ buildStallWatchdog: v }, v ? translate('settings.stallRecoveryEnabled') : translate('settings.stallRecoveryDisabled'))}
                        label={translate('settings.enableStallRecovery')}
                        testId="switch-build-stall-watchdog"
                      />
                    </Row>
                    {settings.buildStallWatchdog !== false && (
                      <>
                        <div className="ic-set-subhead">{translate('settings.advThresholdsSubStall')}</div>
                        <Row title={translate('settings.stallWarningThreshold')}>
                          <NumberField value={drafts.buildStallWarnMin} onChange={v => setDraft('buildStallWarnMin', v)} min={1} max={240} unit={translate('settings.min')} label={translate('settings.warningThreshold')} testId="input-stall-warn-min" />
                        </Row>
                        <Row title={translate('settings.autoRestartThreshold')} hint={translate('settings.mustExceedTheWarningThreshold')}>
                          <NumberField value={drafts.buildStallHealMin} onChange={v => setDraft('buildStallHealMin', v)} min={5} max={720} unit={translate('settings.min')} label={translate('settings.recoveryThreshold')} testId="input-stall-heal-min" />
                        </Row>
                        <Row title={translate('settings.recoveryCooldownInterval')}>
                          <NumberField value={drafts.buildStallCooldownMin} onChange={v => setDraft('buildStallCooldownMin', v)} min={1} max={60} unit={translate('settings.min')} label={translate('settings.recoveryCooldown')} testId="input-stall-cooldown-min" />
                        </Row>
                      </>
                    )}
                  </div>
                </CollapsibleGroup>

                <CollapsibleGroup
                  title={translate('settings.engineCapabilities')}
                  summary={translate('settings.registered', { count: harnesses.length })}
                  open={matrixOpen}
                  onToggle={setMatrixOpen}
                  testId="row-harness-matrix"
                >
                  <div className="ic-set-pad-block">
                    <HarnessMatrix harnesses={harnesses} onStateUpdated={onStateUpdated} notify={notify} />
                  </div>
                </CollapsibleGroup>
              </div>
            </section>

            <section id="adv-storage" className="ic-adv-group" data-testid="adv-section-storage">
              <div className="ic-adv-group-eyebrow">{translate('settings.advStorageEyebrow')}</div>
              <div className="ic-adv-disclosures">
                <CollapsibleGroup
                  title={translate('settings.storageLoad')}
                  summary={translate('settings.databaseAttachmentsLogs')}
                  open={storageOpen}
                  onToggle={setStorageOpen}
                  testId="settings-storage-group"
                >
                  <StorageSection notify={notify} />
                </CollapsibleGroup>
              </div>
            </section>

            <section id="adv-diagnostics" className="ic-adv-group" data-testid="adv-section-diagnostics" aria-label={translate('settings.environmentChecksWakeLog')}>
              <div className="ic-adv-group-eyebrow">{translate('settings.advDiagnosticsEyebrow')}</div>
              <DiagnosticsView embedded notify={notify} onOpenSkills={id => onNavigate('knowledge', { tab: 'skills', id, fromMore: phone })} />
            </section>
          </div>
        )}
        </div>}
        </DraftCount.Provider>

        {dirtyKeys.length > 0 && (
          <div className="ic-set-savebar" role="status" data-testid="settings-savebar">
            <span>{translate('settings.youHave')} {dirtyKeys.length} {translate('settings.unsavedChanges')}</span>
            <span className="ic-spacer" />
            <button type="button" className="ic-btn ghost sm" onClick={() => { editedHosts.current = null; setDrafts(base) }} disabled={saving}>
              <Undo2 size={13} />
              <span>{translate('knowledge.undo')}</span>
            </button>
            <BusyButton className="primary sm" busy={saving} icon={Save} label={translate('common.save')} busyLabel={translate('common.saving')} onClick={handleSaveDrafts} data-testid="btn-save-settings" />
          </div>
        )}
      </div>

      <SettingsFinder open={finding} setOpen={setFinding} member={member} auth={Boolean(auth)}
        icons={TAB_ICONS} phone={phone} onChoose={chooseSetting} />
      <DirectoryPickerModal
        open={pickerOpen}
        title={translate('settings.chooseDefaultCloneDirectory')}
        initialPath={drafts.defaultCloneRoot}
        onSelect={p => setDraft('defaultCloneRoot', p)}
        onClose={() => setPickerOpen(false)}
      />
    </div>
  )
}

const retentionReasonLabels = {
  meta_unreadable: 'settings.retentionUnreadable',
  pinned: 'settings.retentionPinned',
  manual_note: 'settings.retentionNote',
  active_todo: 'settings.retentionTask',
  active_topic: 'settings.retentionTopic',
  referenced: 'settings.retentionReferenced',
  batch_limit: 'settings.retentionLimit',
}

function DailyDocumentRetention({ report, daily }) {
  const title = translate('settings.retentionLastRun')
  if (!report) return <Row title={title} desc={translate('settings.retentionEmpty')} testId="last-daily-retention" />

  const noRecord = translate('settings.maintenanceNoRecord')
  const time = ms => formatShanghaiTime(ms, { year: 'always' })
  const count = n => n == null ? noRecord : n.toLocaleString(localeTag())
  const { documentsBytesFreed: bytes, documentsSkipped: skipped, documentsSkippedReasons: reasons } = report
  const recorded = Object.keys(retentionReasonLabels).filter(key => reasons?.[key] != null)
  const incomplete = skipped > recorded.reduce((sum, key) => sum + reasons[key], 0)
  return (
    <div className="ic-set-row is-stacked ic-retention" data-testid="last-daily-retention">
      <MaintenanceHeader daily={daily} title={report.at == null ? translate('settings.retentionNoTime') : translate('settings.retentionTime', { time: time(report.at) })} />
      <div>
        <div className="ic-retention-head">
          <span className="ic-set-row-title">{title}</span>
          {report.cutoff != null && report.documentsDeleted === 0 && skipped === 0 && !daily?.retention.error &&
            <span className="ic-maintenance-clear">{translate('settings.retentionNoExpired')}</span>}
        </div>
        <div className="ic-set-row-desc">
          {report.cutoff == null
            ? translate('settings.retentionNoCutoff')
            : translate('settings.retentionScope', { cutoff: time(report.cutoff) })}
        </div>
      </div>
      <dl className="ic-retention-summary">
        <div><dt>{translate('settings.retentionDeleted')}</dt><dd>{count(report.documentsDeleted)}</dd></div>
        <div>
          <dt>{translate('settings.retentionFreed')}</dt>
          <dd>
            {bytes == null ? noRecord : formatBytes(bytes)}
            {bytes != null && <FieldHint label={translate('settings.retentionFreed')} text={translate('settings.retentionBytes', { bytes: count(bytes) })} />}
          </dd>
        </div>
        <div><dt>{translate('settings.retentionSkipped')}</dt><dd>{count(skipped)}</dd></div>
      </dl>
      {recorded.length > 0 ? (
        <>
          <div>{translate('settings.retentionReasons')}</div>
          <dl className="ic-retention-reasons">
            {recorded.map(key => (
              <div key={key}><dt>{translate(retentionReasonLabels[key])}</dt><dd>{count(reasons[key])}</dd></div>
            ))}
          </dl>
          {incomplete && <div>{translate('settings.retentionPartial')}</div>}
        </>
      ) : skipped !== 0 && <div>{translate('settings.retentionReasonsUnknown')}</div>}
      <MaintenanceSteps daily={daily} />
    </div>
  )
}

function UpdateSection({ updates, selfUpdate, version, saving, onChange, onOpenTopic, notify }) {
  const { status, enabled, checking, refresh } = updates
  const available = enabled && status?.updateAvailable === true
  const label = !enabled ? translate('updates.disabled')
    : checking ? translate('settings.checking')
    : status?.lastError ? translate('updates.failed')
    : status?.checkedAt == null ? translate('updates.unchecked')
    : !status.latestVersion ? translate('updates.noRelease')
    : available ? translate('updates.available') : translate('updates.current')
  const automatic = translate('updates.automatic')
  return (
    <Section
      title={translate('updates.title')}
      testId="settings-updates"
      actions={
        <button type="button" className="ic-btn sm" disabled={!enabled || saving || checking}
          aria-busy={checking} onClick={refresh} data-testid="update-check-now">
          <RefreshCw size={13} aria-hidden="true" />
          {checking ? translate('settings.checking') : translate('updates.refresh')}
        </button>
      }
    >
      <Row
        title={<span role="status" data-testid="update-status">{label}</span>}
        desc={<>
          {translate('updates.versions', {
            current: status?.currentVersion || version,
            latest: status?.latestVersion ? 'v' + status.latestVersion : '—',
          })}
          <br />
          {translate('updates.lastChecked', { time: formatShanghaiTime(status?.checkedAt, { includeSeconds: true }) })}
        </>}
      >
        {available && (
          <a href={status.releaseUrl} target="_blank" rel="noopener noreferrer" data-testid="update-release">
            {translate('updates.release')}
          </a>
        )}
      </Row>
      <SelfUpdatePanel self={selfUpdate} instructions={translate('updates.instructions', { brand: WORKBENCH_NAME })} onOpenTopic={onOpenTopic} notify={notify} />
      <Row title={automatic} desc={translate('updates.description')}>
        <Switch checked={enabled} disabled={saving} onChange={onChange} label={automatic} testId="switch-update-check" />
      </Row>
    </Section>
  )
}
