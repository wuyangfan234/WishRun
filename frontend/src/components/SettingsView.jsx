import { kernelText } from '../lib/i18n/kernel.js'
import { localeTag, t as translate } from '../lib/i18n/index.js'
import MemorySettings from './MemorySettings.jsx'
import NotificationSettings from './NotificationSettings.jsx'
import LanguageSwitch from './LanguageSwitch.jsx'
import { WORKBENCH_NAME } from '../lib/brand.js'
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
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
  Info,
  LogOut,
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
import { usePresence } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import { copyTextSafe, formatShanghaiTime, logoutAllSessions, resetProjectAvatar, rpc, saveAuthSettings, uploadProjectAvatar } from '../lib/api.js'
import { authDraftFrom, buildAuthPatch, hasAuthDraftChanges } from '../lib/auth-settings.js'
import { formatHarnessLabel } from '../lib/agent-avatar.js'
import ProjectAvatar from './ProjectAvatar.jsx'
import ProjectAvatarPicker from './ProjectAvatarPicker.jsx'
import ProjectGithubBadge from './ProjectGithubBadge.jsx'
import { PALETTES, normalizePalette } from '../lib/theme.js'
import { MAX_CHIEF_REPLY_MAX_CHARS, MIN_CHIEF_REPLY_MAX_CHARS } from '../../../src/shared/reply-length.mjs'
import {
  ADV_JUMP_FLIGHT_MS,
  ADV_JUMP_HOLD_MS,
  SETTINGS_ADV_SECTIONS,
  SETTINGS_ADVANCED_TAB,
  SETTINGS_TABS,
  buildSettingsPatch,
  computeAdvJumpTop,
  computeAdvNavEdges,
  computeAdvNavScrollLeft,
  diffDraftKeys,
  draftsFromSettings,
  rollbackDrafts,
  stepAdvJump,
  syncDraftsAfterSave,
  normalizeSettingsTab,
  projectDeleteGuard,
  projectDeletedNotice,
  allowedHostsNeedRestart,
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
import { useConfirm } from './ConfirmDialog.jsx'
import SelfUpdatePanel from './SelfUpdatePanel.jsx'
import DiagnosticsView from './DiagnosticsView.jsx'
import { QUOTA_VIEW_ID, quotaOverviewText, summarizeQuotaOverview } from '../lib/quota-view.js'
import DirectoryPickerModal from './DirectoryPickerModal.jsx'
import EngineLogo from './EngineLogo.jsx'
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
  security: Shield,
  diagnostics: SlidersHorizontal,
}

function isLoopbackHost() {
  if (typeof window === 'undefined') return true
  const h = String(window.location?.hostname || '').toLowerCase()
  return !h || h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]'
}

/** Accessible on/off switch (single clean control instead of raw checkbox). */
export function Switch({ checked, onChange, disabled = false, label, testId }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={Boolean(checked)}
      aria-label={label}
      disabled={disabled}
      className={`ic-switch-btn ${checked ? 'is-on' : ''}`}
      onClick={() => onChange?.(!checked)}
      data-testid={testId}
    >
      <span className="ic-switch-thumb" aria-hidden="true" />
    </button>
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

function NumberField({ value, onChange, min, max, unit, label, testId }) {
  return (
    <label className="ic-num-field">
      <input
        type="number"
        inputMode="numeric"
        className="ic-num-input"
        min={min}
        max={max}
        value={value}
        onChange={e => onChange?.(e.target.value)}
        aria-label={label}
        data-testid={testId}
      />
      {unit && <span className="ic-num-unit">{unit}</span>}
    </label>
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

function NotificationsSection({ settings, savingKey, saveNow, notify }) {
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
          disabled={savingKey === 'notifyPopup'}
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
            disabled={savingKey === 'notifySound'}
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
            disabled={savingKey === 'notifyBrowser' || requesting}
            onChange={handleBrowserSwitch}
            label={translate('settings.desktopNotifications')}
            testId="switch-notify-browser"
          />
        </div>
      </Row>
    </Section>
  )
}

function AuthSection({ auth, onAuthChanged, notify }) {
  const [draft, setDraft] = useState(() => authDraftFrom(auth))
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [showCreds, setShowCreds] = useState(() => !auth?.hasPassword)
  const { confirm, dialog: confirmDialog } = useConfirm()
  const set = (k, v) => { setDraft(prev => ({ ...prev, [k]: v })); setError('') }
  const enabled = Boolean(auth?.enabled)
  const dirty = hasAuthDraftChanges(draft, auth)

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
      message: translate('settings.rotateTheSigningKeyAndSign'),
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
      title={translate('settings.loginProtection')}
      actions={auth?.hasPassword ? (
        <button type="button" className="ic-btn ghost sm" onClick={() => setShowCreds(v => !v)}>
          {showCreds ? translate('settings.hideCredentials') : translate('settings.editCredentials')}
        </button>
      ) : null}
      testId="settings-auth"
    >
      <Row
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
      </Row>
      {(showCreds || dirty || Boolean(error)) && (
        <>
          <Row title={translate('login.username')}>
            <input
              className="ic-input ic-set-input"
              value={draft.username}
              onChange={e => set('username', e.target.value)}
              autoComplete="username"
              spellCheck={false}
              aria-label={translate('login.username')}
              data-testid="input-auth-username"
            />
          </Row>
          <Row title={translate('settings.newPassword')} desc={translate('settings.atLeast8CharactersLeaveBlank')} stacked>
            <div className="ic-auth-pw-grid">
              <input
                className="ic-input"
                type="password"
                value={draft.newPassword}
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
                onChange={e => set('confirmPassword', e.target.value)}
                autoComplete="new-password"
                placeholder={translate('settings.confirmPassword')}
                aria-label={translate('settings.repeatNewPassword')}
                data-testid="input-auth-confirm-password"
              />
            </div>
          </Row>
          <Row title={translate('settings.sessionLifetime')}>
            <NumberField value={draft.sessionDays} onChange={v => set('sessionDays', v)} min={1} max={365} unit={translate('settings.days')} label={translate('settings.sessionLifetime')} testId="input-auth-session-days" />
          </Row>
          {enabled && (
            <Row title={translate('settings.currentPassword')} desc={translate('settings.requiredToChangeCredentialsOrDisable')}>
              <input
                className="ic-input ic-set-input"
                type="password"
                value={draft.currentPassword}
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
        <Row title={translate('settings.signOutEverywhere2')} desc={translate('settings.rotateTheSigningKeyAndInvalidate')}>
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

function AgentsEnginesTab({ state, drafts, setDraft, savingKey, saveNow, onStateUpdated, onNavigate, notify }) {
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
          <select
            className="ic-select ic-set-select"
            value={drafts.chiefAgentId}
            disabled={savingKey === 'chiefAgentId'}
            onChange={e => { setDraft('chiefAgentId', e.target.value); saveNow({ chiefAgentId: e.target.value }, translate('settings.defaultLeadUpdated')) }}
            data-testid="select-chief-agent"
          >
            {chiefOptions.map(a => (
              <option key={a.id} value={a.id}>{a.name}{a.harness ? ` · ${formatHarnessLabel(a.harness, harnesses)}` : ''}</option>
            ))}
          </select>
        </Row>
        <Row title={translate('settings.defaultEngine')} desc={translate('settings.localCliUsedForNewAgents')}>
          <select
            className="ic-select ic-set-select"
            value={drafts.defaultHarness}
            disabled={savingKey === 'defaultHarness'}
            onChange={e => { setDraft('defaultHarness', e.target.value); saveNow({ defaultHarness: e.target.value }, translate('settings.defaultEngineUpdated')) }}
            data-testid="select-default-harness"
          >
            {harnessOptions.map(h => {
              const st = h.status ? harnessState(h) : ''
              const tag = st && st !== 'available' ? translate('punctuation.parentheses', { text: statusMeta(st).label }) : ''
              return (
                <option key={h.id} value={h.id} disabled={!isHarnessSelectable(h, drafts.defaultHarness)}>
                  {formatHarnessLabel(h.id, harnessOptions)}{tag}
                </option>
              )
            })}
          </select>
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
  const [pendingAvatarFile, setPendingAvatarFile] = useState(null)
  const [pendingAvatarReset, setPendingAvatarReset] = useState(false)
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
      onCancel?.()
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
      <div className="ic-project-editor-grid">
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
        <label className="ic-field">
          <span className="ic-label">{translate('settings.testTimeoutS')}</span>
          <input
            type="number"
            min={30}
            max={3600}
            className="ic-input ic-mono"
            value={draft.testTimeoutSec}
            onChange={e => set('testTimeoutSec', e.target.value)}
            placeholder={translate('settings.globalDefaultIfBlank')}
            data-testid={`project-timeout-${project.id}`}
          />
        </label>
        <label className="ic-field">
          <span className="ic-label">{translate('settings.owner')}</span>
          <select className="ic-select" value={draft.ownerAgentId} onChange={e => set('ownerAgentId', e.target.value)}>
            <option value="">{translate('settings.autoSelect')}</option>
            {builders.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
        <label className="ic-field">
          <span className="ic-label">{translate('settings.reviewer')}</span>
          <select className="ic-select" value={draft.reviewerAgentId} onChange={e => set('reviewerAgentId', e.target.value)}>
            <option value="">{translate('settings.autoSelect')}</option>
            {builders.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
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
        <button type="button" className="ic-btn ghost sm" onClick={() => onOpenFullEdit?.(project)}>
          {translate('settings.moreSettings')}
        </button>
        <button type="button" className="ic-btn sm" onClick={onCancel}>{translate('common.collapse')}</button>
        <button type="button" className="ic-btn primary sm" disabled={saving || removing} onClick={handleSave} data-testid={`btn-save-project-${project.id}`}>
          <Save size={13} />
          <span>{saving ? translate('common.saving') : translate('common.save')}</span>
        </button>
      </div>
      {confirmDialog}
    </div>
  )
}

const PROJECT_SWITCHES = [
  { key: 'autoDispatch', get title() { return translate('settings.autoDispatch') }, get desc() { return translate('settings.startNewCardsWhenReady') }, getter: p => p.autoDispatch !== false },
  { key: 'autoAnswerRoutine', get title() { return translate('settings.autoAnswerRoutineQuestions') }, get desc() { return translate('settings.letTheLeadAnswerRoutineRequests') }, getter: p => Boolean(p.autoAnswerRoutine) },
  { key: 'autoMergeAfterReview', get title() { return translate('settings.mergeAfterApproval') }, get desc() { return translate('settings.mergeIntoTheDefaultBranchAfter') }, getter: p => Boolean(p.autoMergeAfterReview) },
  { key: 'requireHumanForDeploy', get title() { return translate('settings.manualDeploymentApproval') }, get desc() { return translate('settings.requireYourConfirmationBeforeDeployment') }, getter: p => p.requireHumanForDeploy !== false },
  { key: 'requireUiConfirm', get title() { return translate('settings.requireUiConfirmation') }, get desc() { return translate('settings.requireUiConfirmationDesc') }, getter: p => Boolean(p.requireUiConfirm) },
]

function ProjectsTab({ state, drafts, setDraft, onOpenPicker, onAddProject, onEditProject, onStateUpdated, notify }) {
  const projects = state?.projects || []
  const agents = state?.agents || []
  const todos = state?.todos || []
  const [editingId, setEditingId] = useState('')
  const [busyKey, setBusyKey] = useState('')

  const applyResult = res => {
    if (res?.state) onStateUpdated?.(res.state)
  }

  const toggleProject = async (project, key, value) => {
    setBusyKey(`${project.id}:${key}`)
    try {
      const res = await rpc('update-project', { id: project.id, [key]: value })
      applyResult(res)
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setBusyKey('')
    }
  }

  return (
    <>
      <Section title={translate('settings.importDirectory')}>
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
      </Section>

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
                  onClick={() => setEditingId(editing ? '' : p.id)}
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
                          disabled={busyKey === `${p.id}:${sw.key}`}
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
                    onSaved={applyResult}
                    onOpenFullEdit={onEditProject}
                    onCancel={() => setEditingId('')}
                    notify={notify}
                  />
                </div>
              )}
            </div>
          )
        })}
      </Section>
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

export default function SettingsView({
  state,
  updates,
  selfUpdate,
  focus = null,
  themePref,
  activeTab: controlledTab,
  onChangeTab,
  onChangeTheme,
  palette,
  onChangePalette,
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
  const [localTab, setLocalTab] = useState(() => normalizeSettingsTab(controlledTab))
  const activeTab = controlledTab ? normalizeSettingsTab(controlledTab) : localTab
  const isAdvanced = activeTab === SETTINGS_ADVANCED_TAB.id
  const [lastPrimaryTab, setLastPrimaryTab] = useState(() => {
    const init = normalizeSettingsTab(controlledTab)
    return init === SETTINGS_ADVANCED_TAB.id ? 'general' : init
  })
  useEffect(() => {
    if (activeTab !== SETTINGS_ADVANCED_TAB.id) setLastPrimaryTab(activeTab)
  }, [activeTab])
  const selectTab = useCallback(next => {
    const normalized = normalizeSettingsTab(next)
    if (activeTab !== SETTINGS_ADVANCED_TAB.id && normalized === SETTINGS_ADVANCED_TAB.id) {
      setLastPrimaryTab(activeTab)
    }
    setLocalTab(normalized)
    onChangeTab?.(normalized)
  }, [activeTab, onChangeTab])
  const exitAdvanced = useCallback(() => {
    selectTab(lastPrimaryTab || 'general')
  }, [lastPrimaryTab, selectTab])

  const base = useMemo(() => draftsFromSettings(settings), [settings])
  const baseRef = useRef(base)
  const [drafts, setDrafts] = useState(base)
  useEffect(() => {
    setDrafts(prev => {
      const next = { ...prev }
      for (const k of Object.keys(base)) {
        if (String(prev[k]) === String(baseRef.current[k])) next[k] = base[k]
      }
      return next
    })
    baseRef.current = base
  }, [base])
  const setDraft = (k, v) => setDrafts(prev => ({ ...prev, [k]: v }))
  const dirtyKeys = diffDraftKeys(drafts, base)
  const [notificationDirty, setNotificationDirty] = useState(false)
  const hasDirty = dirtyKeys.length > 0 || notificationDirty
  useEffect(() => {
    onDirtyChange?.(hasDirty)
  }, [hasDirty, onDirtyChange])
  useEffect(() => () => { onDirtyChange?.(false) }, [onDirtyChange])
  useEffect(() => {
    if (focus) document.querySelector(`[data-testid="${focus.id}"]`)?.scrollIntoView({ block: 'center' })
  }, [focus])

  const [retentionInfo, setRetentionInfo] = useState(null)
  const [saving, setSaving] = useState(false)
  const [savingKey, setSavingKey] = useState('')
  const [cleaning, setCleaning] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const scrollRef = useRef(null)
  const advNavRef = useRef(null)
  const advNavTrackRef = useRef(null)
  const jumpLockRef = useRef(null)
  const [activeAdvSection, setActiveAdvSection] = useState('overview')
  const activeAdvSectionRef = useRef(activeAdvSection)
  activeAdvSectionRef.current = activeAdvSection
  const [advNavEdges, setAdvNavEdges] = useState({ left: false, right: false })
  const [thresholdsOpen, setThresholdsOpen] = useState(false)
  const [matrixOpen, setMatrixOpen] = useState(false)
  const [storageOpen, setStorageOpen] = useState(false)

  const syncAdvNavEdges = useCallback(() => {
    const track = advNavTrackRef.current
    if (!track) return
    const next = computeAdvNavEdges({
      scrollLeft: track.scrollLeft,
      clientWidth: track.clientWidth,
      scrollWidth: track.scrollWidth,
    })
    setAdvNavEdges(prev => (prev.left === next.left && prev.right === next.right ? prev : next))
  }, [])

  const revealAdvNavItem = useCallback((secId, { instant = false } = {}) => {
    const track = advNavTrackRef.current
    if (!track || !secId) return
    const link = track.querySelector(`[data-testid="adv-nav-${secId}"]`)
    if (!link) {
      syncAdvNavEdges()
      return
    }
    const trackRect = track.getBoundingClientRect()
    const linkRect = link.getBoundingClientRect()
    const itemLeft = linkRect.left - trackRect.left + track.scrollLeft
    const nextLeft = computeAdvNavScrollLeft({
      scrollLeft: track.scrollLeft,
      clientWidth: track.clientWidth,
      scrollWidth: track.scrollWidth,
      itemLeft,
      itemWidth: linkRect.width,
    })
    if (Math.abs(nextLeft - track.scrollLeft) >= 1) {
      const reduced = instant || (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)
      if (typeof track.scrollTo === 'function') {
        track.scrollTo({ left: nextLeft, behavior: reduced ? 'auto' : 'smooth' })
      } else {
        track.scrollLeft = nextLeft
      }
    }
    syncAdvNavEdges()
  }, [syncAdvNavEdges])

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
    if (activeTab !== 'security') return
    rpc('get-retention-status', {}).then(setRetentionInfo).catch(() => {})
  }, [activeTab])

  const [access, setAccess] = useState(null)
  useEffect(() => {
    if (activeTab !== 'security') return undefined
    let alive = true
    fetch('/api/system/info', { credentials: 'same-origin' })
      .then(res => (res.ok ? res.json() : null))
      .then(info => { if (alive && info?.access) setAccess(info.access) })
      .catch(() => {})
    return () => { alive = false }
  }, [activeTab])
  const hostsNeedRestart = allowedHostsNeedRestart(settings.allowedHosts || '', access ? access.fromSettings : null)

  const saveNow = async (patch, okText) => {
    const key = Object.keys(patch)[0] || ''
    setSavingKey(key)
    try {
      const res = await rpc('save-settings', patch)
      if (res.state) onStateUpdated?.(res.state)
      if (okText) notify?.(okText, 'success')
    } catch (err) {
      setDrafts(prev => rollbackDrafts(prev, patch, baseRef.current))
      notify?.(String(err?.message || err), 'error')
    } finally {
      setSavingKey('')
      // The database write can succeed even if the response snapshot fails.
      if (key === 'updateCheckEnabled') await updates.sync()
    }
  }

  const handleSaveDrafts = async () => {
    if (dirtyKeys.length === 0) return
    setSaving(true)
    try {
      const res = await rpc('save-settings', buildSettingsPatch(drafts, dirtyKeys))
      if (res.state) onStateUpdated?.(res.state)
      setDrafts(prev => syncDraftsAfterSave(prev, dirtyKeys, res.state?.settings || res.settings))
      notify?.(translate('settings.settingsSaved'), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleRetentionCleanup = async () => {
    setCleaning(true)
    try {
      const days = Math.max(1, Math.min(365, Number(drafts.retentionDays) || 30))
      const res = await rpc('run-retention-cleanup', { retentionDays: days })
      notify?.(translate('settings.archivedCardsClearedLogsAndAttachments', { archivedTodos: res.archivedTodos || 0, cardsArchived: res.cardsArchived || 0, wakeDeleted: res.wakeDeleted || 0, documentsDeleted: res.documentsDeleted || 0, attachmentsDeleted: res.attachmentsDeleted || 0 }), 'success')
      const next = await rpc('get-retention-status', {})
      setRetentionInfo(next)
      const st = await rpc('get-state', {})
      onStateUpdated?.(st)
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setCleaning(false)
    }
  }

  const currentTab = isAdvanced
    ? SETTINGS_ADVANCED_TAB
    : (SETTINGS_TABS.find(t => t.id === activeTab) || SETTINGS_TABS[0])
  const prevPrimaryLabel = (SETTINGS_TABS.find(t => t.id === lastPrimaryTab) || SETTINGS_TABS[0]).label
  const hostsDefaultOpen = hostsNeedRestart || Boolean(String(drafts.allowedHosts || '').trim()) || !isLoopbackHost()
  const updateSection = (
    <UpdateSection updates={updates} selfUpdate={selfUpdate} version={state.version} saving={savingKey === 'updateCheckEnabled'}
      onOpenTopic={onOpenTopic} notify={notify} onChange={value => saveNow({ updateCheckEnabled: value })} />
  )

  const tabTrackRef = useRef({ tab: activeTab, switched: false })
  if (tabTrackRef.current.tab !== activeTab) {
    tabTrackRef.current = { tab: activeTab, switched: true }
  }
  const settingsTabAnim = tabTrackRef.current.switched

  return (
    <div className={`ic-page-scroll${isAdvanced ? ' ic-adv-scroll' : ''}`} ref={scrollRef}>
      <div className={`ic-page-inner ic-settings-inner ic-settings-minimal${isAdvanced ? ' is-advanced' : ''}`}>
        {isAdvanced ? (
          <>
            <div className="ic-settings-subhead" data-testid="settings-advanced-header">
              <div className="ic-settings-subhead-bar">
                <button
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
              <h1 className="ic-page-title">{translate('nav.settings')}</h1>
              <div className="ic-hint">{currentTab.desc}</div>
            </div>

            <div className="ic-settings-nav-bar">
              <div className="ic-tab-group ic-settings-tabs" role="tablist" aria-label={translate('settings.settingsSections')}>
                {SETTINGS_TABS.map(t => {
                  const Icon = TAB_ICONS[t.id] || Activity
                  return (
                    <button
                      key={t.id}
                      type="button"
                      role="tab"
                      aria-selected={activeTab === t.id}
                      className={`ic-tab-btn ${activeTab === t.id ? 'active' : ''}`}
                      onClick={() => selectTab(t.id)}
                      data-testid={`settings-tab-${t.id}`}
                    >
                      <Icon size={14} />
                      <span>{t.label}</span>
                    </button>
                  )
                })}
              </div>
              <button
                type="button"
                className="ic-btn ghost sm ic-settings-adv-tab"
                onClick={() => selectTab(SETTINGS_ADVANCED_TAB.id)}
                data-testid={`settings-tab-${SETTINGS_ADVANCED_TAB.id}`}
              >
                <SlidersHorizontal size={13} />
                <span>{SETTINGS_ADVANCED_TAB.label}</span>
                <ChevronRight size={13} aria-hidden="true" />
              </button>
            </div>
          </>
        )}

        <div key={activeTab} className={settingsTabAnim ? 'ic-tab-panel-anim' : undefined} data-settings-panel={activeTab}>
        {activeTab === 'general' && (
          <>
            <Section title={translate('settings.appearance')}>
              <Row title={translate('locale.label')}>
                <LanguageSwitch />
              </Row>
              <Row title={translate('settings.theme')}>
                <div className="ic-tab-group" role="radiogroup" aria-label={translate('settings.theme')}>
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
                      className={`ic-tab-btn ${themePref === id ? 'active' : ''}`}
                      onClick={e => onChangeTheme?.(id, e)}
                      data-testid={`theme-${id}`}
                    >
                      <Icon size={13} />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              </Row>
              <Row
                title={translate('settings.colorPalette')}
                desc={translate('settings.allPalettesSupportLightAndDark', { count: PALETTES.length })}
                stacked
                testId="settings-palette-row"
              >
                <div className="ic-palette-strip" role="radiogroup" aria-label={translate('settings.colorPalette')}>
                  {PALETTES.map(p => {
                    const selected = normalizePalette(palette) === p.id
                    return (
                      <button
                        key={p.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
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
                        <span className="ic-palette-dots" aria-hidden="true">
                          <span className="ic-palette-dot" style={{ background: p.swatches[1] || p.swatches[0] }} data-swatch={p.swatches[1] || p.swatches[0]} />
                          <span className="ic-palette-dot is-base" style={{ background: p.swatches[0] }} data-swatch={p.swatches[0]} />
                        </span>
                        <span className="ic-palette-pill-label">{p.label}</span>
                        {selected && <Check size={11} strokeWidth={2.5} aria-hidden="true" />}
                      </button>
                    )
                  })}
                </div>
              </Row>
            </Section>

            {updateSection}

            <Section title={translate('settings.chatDefaults')}>
              <Row
                title={translate('settings.enableAutoForNewTopics')}
                desc={translate('settings.wakeTheLeadWhenACard')}
                hint={translate('settings.onlyAffectsNewTopicsToggleIndividual')}
              >
                <Switch
                  checked={settings.newTopicAutopilotDefault !== false}
                  disabled={savingKey === 'newTopicAutopilotDefault'}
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
                  disabled={savingKey === 'chiefVisualBlocksEnabled'}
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

            <NotificationsSection settings={settings} savingKey={savingKey} saveNow={saveNow} notify={notify} />

            <div className="ic-settings-footer-link">
              <button
                type="button"
                className="ic-btn ghost sm"
                onClick={() => selectTab('diagnostics')}
                data-testid="settings-open-diagnostics"
              >
                <SlidersHorizontal size={13} />
                <span>{translate('settings.advancedDiagnosticsLimitsCapabilitiesStorageAnd')}</span>
                <ChevronRight size={13} />
              </button>
            </div>
          </>
        )}

        {activeTab === 'agents' && (
          <AgentsEnginesTab
            state={state}
            drafts={drafts}
            setDraft={setDraft}
            savingKey={savingKey}
            saveNow={saveNow}
            onStateUpdated={onStateUpdated}
            onNavigate={onNavigate}
            notify={notify}
          />
        )}

        {activeTab === 'projects' && (
          <ProjectsTab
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

        {activeTab === 'memory' && <MemorySettings state={state} notify={notify} />}

        {(activeTab === 'notifications' || notificationDirty) && (
          <div hidden={activeTab !== 'notifications'}>
            <NotificationSettings Switch={Switch} notify={notify} onDirtyChange={setNotificationDirty} />
          </div>
        )}

        {activeTab === 'security' && (
          <>
            {auth && <AuthSection auth={auth} onAuthChanged={onAuthChanged} notify={notify} />}
            <Section title={translate('settings.dataArchives')}>
              <Row
                title={translate('settings.dataRetention')}
                desc={retentionInfo
                  ? translate('settings.wakeLogsAttachments', { wakeLogCount: retentionInfo.wakeLogCount ?? '—', documentCount: retentionInfo.documentCount ?? '—', attachmentCount: retentionInfo.attachmentCount ?? '—' })
                  : translate('settings.archiveCompletedCardsAndRemoveExpired')}
              >
                <div className="ic-notify-control">
                  <NumberField value={drafts.retentionDays} onChange={v => setDraft('retentionDays', v)} min={1} max={365} unit={translate('settings.days')} label={translate('settings.retention')} testId="input-retention-days" />
                  <button type="button" className="ic-btn ghost sm" disabled={cleaning} onClick={handleRetentionCleanup} data-testid="btn-retention-cleanup">
                    <Trash2 size={13} />
                    <span>{cleaning ? translate('settings.cleaning') : translate('settings.cleanNow')}</span>
                  </button>
                </div>
              </Row>
              {retentionInfo && <DailyDocumentRetention report={retentionInfo.lastDailyRetention} />}
              <Row
                title={translate('settings.archiveIdleTopics')}
                desc={translate('settings.archivedTopicsKeepTheirDataRestore')}
                hint={translate('settings.aDailyCheckArchivesIdleUnpinned')}
              >
                <Switch
                  checked={settings.topicAutoArchive !== false}
                  disabled={savingKey === 'topicAutoArchive'}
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

            <CollapsibleGroup
              title={translate('settings.allowedHosts')}
              summary={hostsNeedRestart ? translate('settings.restartRequired') : (access?.allowedHosts?.length ? translate('settings.hosts', { count: access.allowedHosts.length }) : translate('settings.localLanOnly'))}
              defaultOpen={hostsDefaultOpen}
              testId="settings-allowed-hosts"
            >
              <div className="ic-set-list">
                <Row
                  title={translate('settings.allowedDomains')}
                  desc={translate('settings.separateWithCommasOrNewlinesWithout')}
                  hint={translate('settings.enterPublicDomainsUsedByA')}
                  stacked
                >
                  <textarea
                    className="ic-textarea ic-mono ic-hosts-input"
                    rows={2}
                    value={drafts.allowedHosts}
                    onChange={e => setDraft('allowedHosts', e.target.value)}
                    placeholder="ic.example.com, ic.example.net:8443"
                    aria-label={translate('settings.allowedDomains')}
                    spellCheck={false}
                    data-testid="input-allowed-hosts"
                  />
                  <div className="ic-set-row-desc" data-testid="allowed-hosts-active">
                    {access
                      ? (access.allowedHosts.length
                          ? translate('settings.active', { first: access.allowedHosts.join(translate('punctuation.list')), second: access.fromCli.length ? translate('settings.includesStartupFlags', { value: access.fromCli.join(translate('punctuation.list')) }) : '' })
                          : translate('settings.activeLocalOnly', { value: access.allowLan ? translate('settings.lan') : '' }))
                      : translate('settings.loadingActiveHosts')}
                  </div>
                  {hostsNeedRestart && (
                    <div className="ic-badge warn" data-testid="allowed-hosts-restart">{translate('settings.savedRestartTheKernelToApply')}</div>
                  )}
                </Row>
              </div>
            </CollapsibleGroup>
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
                        disabled={savingKey === 'memoryEnabled'}
                        onChange={v => saveNow({ memoryEnabled: v }, v ? translate('settings.memoryInjectionEnabled') : translate('settings.memoryInjectionDisabled'))}
                        label={translate('settings.memoryInjection')}
                        testId="switch-memory-enabled"
                      />
                    </Row>
                    <Row title={translate('settings.confirmUnreviewedMerges')} desc={translate('settings.codeWithoutIndependentApprovalCannotMerge')}>
                      <Switch
                        checked={settings.confirmUnreviewedMerge !== false}
                        disabled={savingKey === 'confirmUnreviewedMerge'}
                        onChange={v => saveNow({ confirmUnreviewedMerge: v }, v ? translate('settings.unreviewedMergesRequireConfirmation') : translate('settings.unreviewedMergeConfirmationDisabled'))}
                        label={translate('settings.confirmUnreviewedMerges')}
                        testId="switch-confirm-unreviewed-merge"
                      />
                    </Row>
                    <Row title={translate('settings.stallRecovery')} desc={translate('settings.warnAfterInactivityThenStopAnd')}>
                      <Switch
                        checked={settings.buildStallWatchdog !== false}
                        disabled={savingKey === 'buildStallWatchdog'}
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
              <DiagnosticsView embedded notify={notify} />
            </section>
          </div>
        )}
        </div>

        {dirtyKeys.length > 0 && (
          <div className="ic-set-savebar" role="status" data-testid="settings-savebar">
            <span>{translate('settings.youHave')} {dirtyKeys.length} {translate('settings.unsavedChanges')}</span>
            <span className="ic-spacer" />
            <button type="button" className="ic-btn ghost sm" onClick={() => setDrafts(base)} disabled={saving}>
              <Undo2 size={13} />
              <span>{translate('knowledge.undo')}</span>
            </button>
            <button type="button" className="ic-btn primary sm" onClick={handleSaveDrafts} disabled={saving} data-testid="btn-save-settings">
              <Save size={13} />
              <span>{saving ? translate('common.saving') : translate('common.save')}</span>
            </button>
          </div>
        )}
      </div>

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
}

function DailyDocumentRetention({ report }) {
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
      <div>
        <div className="ic-retention-head">
          <span className="ic-set-row-title">{title}</span>
          <span>{report.at == null ? translate('settings.retentionNoTime') : translate('settings.retentionTime', { time: time(report.at) })}</span>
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
