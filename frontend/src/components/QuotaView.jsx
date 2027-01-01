import { kernelText, quotaName } from '../lib/i18n/kernel.js'
import { t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  Asterisk,
  Check,
  ChevronRight,
  FileKey,
  Link2,
  Monitor,
  Moon,
  Orbit,
  Rocket,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  Waves,
  Zap,
  Gauge,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react'
import { OrbitSparkIcon } from './Icons.jsx'
import { NoQuotaIllustration } from './BrandIllustrations.jsx'
import { AUTH_MODE_OPTIONS, formatShanghaiTime, rpc } from '../lib/api.js'
import { formatPauseEta, resumedByLabel } from '../lib/quota-pause.js'
import {
  describeQuotaProvider,
  formatResetCountdown,
  isBuiltinQuotaProvider,
  providerFormFromRow,
  quotaFailureRemedy,
  quotaPolicyNotice,
  quotaResetAt,
  toSavePayload,
} from '../lib/quota-view.js'
import { mergeQuotaRows } from '../lib/quota-auto-refresh.js'
import TokenUsageDashboard from './TokenUsageDashboard.jsx'
import { isReducedMotion, usePresence, useRetainedValue } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import { useConfirm } from './ConfirmDialog.jsx'
import useHoldPage, { isChanged } from './useHoldPage.js'
import useLiveRefresh from './useLiveRefresh.js'
import useDialogFocus from './useDialogFocus.js'

const TONE_BADGE = { ok: 'success', warn: 'warn', danger: 'danger', muted: '' }

/** Why the Agent was paused: three lines on a phone, a longer text opens on a tap (#472). */
function PauseReason({ text }) {
  const ref = useRef(null)
  const [long, setLong] = useState(false)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    if (open) return undefined
    const watch = new ResizeObserver(() => setLong(ref.current?.scrollHeight > ref.current?.clientHeight + 1))
    watch.observe(ref.current)
    return () => watch.disconnect()
  }, [text, long, open])
  const lines = <span ref={ref} className={`ic-pause-reason${open ? ' is-open' : ''}`}>{text}</span>
  if (!long) return lines
  return (
    <button type="button" className="ic-pause-reason-btn" aria-expanded={open} onClick={() => setOpen(!open)} data-testid="quota-pause-reason">
      {lines}
      <span className="ic-pause-reason-more">{translate(open ? 'common.collapse' : 'common.expand')}</span>
    </button>
  )
}

/** One pause as a block of lines; the desktop has the same facts in a table row. */
function PauseItem({ pause }) {
  const at = ms => formatShanghaiTime(ms, { includeSeconds: true })
  return (
    <li className="ic-pause-item" data-testid="quota-pause-item">
      <div className="ic-pause-item-head">
        <span className="ic-mono">{at(pause.pausedAt)}</span>
        <span className={`ic-badge ${pause.resumedAt ? '' : 'warn'}`}>{translate(pause.resumedAt ? 'quota.lifted' : 'quota.paused')}</span>
      </div>
      <strong>{pause.agentName}</strong>
      <PauseReason text={kernelText(pause.reason)} />
      {Boolean(pause.resumedAt) && (
        <div className="ic-pause-item-lift" data-testid="quota-pause-lift">
          {resumedByLabel(pause.resumedBy)} · <span className="ic-mono">{at(pause.resumedAt)}</span>
        </div>
      )}
    </li>
  )
}

// #75 quota pause gate: live state, settings and the pause history (audit of every lift).
// Moved here from DiagnosticsQuotaView in #78 (quota is its own page now).
function QuotaGateCard({ gate, readOnly, phone, onResume, onSaved, notify }) {
  const [saving, setSaving] = useState(false)
  const [resuming, setResuming] = useState('')
  if (!gate) return null
  const settings = gate.settings || {}
  const save = async patch => {
    setSaving(true)
    try {
      await rpc('save-settings', patch)
      await onSaved?.()
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setSaving(false)
    }
  }
  const resume = async agentId => {
    setResuming(agentId)
    try {
      await onResume(agentId)
    } finally {
      setResuming('')
    }
  }
  return (
    <div className="ic-card ic-quota-gate" data-testid="quota-gate-card">
      <div className="ic-card-head">
        <div className="ic-card-title">
          <ShieldAlert size={15} strokeWidth={1.7} />
          {translate('quota.quotaPauses')}
        </div>
        <span className={`ic-badge ${gate.paused ? 'warn' : ''}`} data-testid="quota-gate-status">
          {gate.paused ? translate('quota.pausedQueued', { queuedCount: gate.queuedCount }) : translate('quota.dispatchActive')}
        </span>
      </div>
      <div className="ic-hint" style={{ marginBottom: '8px' }}>
        {translate('quota.dispatchPausesWhenAllModelsFor')}
      </div>
      {gate.active?.length > 0 && gate.active.map(p => (
        <div key={p.id} className="ic-queue-item" data-testid={`quota-gate-active-${p.agentId}`}>
          <span><strong>{p.agentName}</strong> · {p.configCount} {translate('quota.modelsCoolingDown')} {p.queuedCount} {translate('quota.queued')}</span>
          <span className="ic-mono">{p.untilMs ? translate('quota.expectedRecovery', { value: formatPauseEta(p.untilMs) }) : ''}</span>
          {phone && (
            <button
              type="button"
              className="ic-btn sm"
              onClick={() => resume(p.agentId)}
              disabled={Boolean(resuming)}
              title={translate('quotaPauseBanner.clearThisAgentsQuotaCooldownAnd')}
              data-testid="quota-gate-resume"
            >
              <Play size={13} strokeWidth={1.9} />
              <span>{translate(resuming === p.agentId ? 'quotaPauseBanner.resuming' : 'quotaPauseBanner.resume')}</span>
            </button>
          )}
        </div>
      ))}
      {!readOnly && <div className="ic-row ic-quota-gate-opts">
        <label className="ic-row ic-quota-gate-auto" style={{ gap: '6px' }}>
          <input
            type="checkbox"
            checked={Boolean(settings.quotaAutoResume)}
            disabled={saving}
            onChange={e => save({ quotaAutoResume: e.target.checked })}
            data-testid="quota-gate-auto-resume"
          />
          <span>{translate('quota.resumeOnSuccessfulQuotaCheckEvery')} {Math.round((settings.quotaProbeIntervalMs || 0) / 60000)} {translate('quota.min')}</span>
        </label>
        <label className="ic-row ic-quota-gate-limit" style={{ gap: '8px', flexShrink: 0 }}>
          <span style={{ whiteSpace: 'nowrap' }}>{translate('quota.quotaFailureLimitPerCard')}</span>
          <select
            className="ic-select sm"
            style={{ width: 'auto' }}
            value={settings.quotaFailLimit || 3}
            disabled={saving}
            onChange={e => save({ quotaFailLimit: Number(e.target.value) })}
            data-testid="quota-gate-fail-limit"
          >
            {[1, 2, 3, 4, 5, 8, 10].map(n => <option key={n} value={n}>{translate('quota.failureCount', { count: n })}</option>)}
          </select>
        </label>
      </div>}
      {gate.lastResume && (
        <div className="ic-hint" data-testid="quota-gate-last-resume">
          {translate('quota.lastResumed')}{gate.lastResume.agentName} · {resumedByLabel(gate.lastResume.by)} · {formatShanghaiTime(gate.lastResume.at, { includeSeconds: true })}
        </div>
      )}
      {gate.blockedTodos?.length > 0 && (
        <div className="ic-hint" data-testid="quota-gate-blocked">
          {translate('quota.markedQuotaBlocked')}{gate.blockedTodos.map(t => `#${t.number}`).join(translate('punctuation.list'))}{translate('quota.retryOnTheCard')}
        </div>
      )}
      <div className="ic-hint" style={{ margin: '10px 0 4px' }}>{translate(phone ? 'quota.pauseHistoryBeijing' : 'quota.pauseHistory')}</div>
      {!gate.history?.length ? (
        <div className="ic-hint">{translate('quota.noPausesYet')}</div>
      ) : phone ? (
        <ul className="ic-pause-list" data-testid="quota-gate-history">
          {gate.history.slice(0, 10).map(h => <PauseItem key={h.id} pause={h} />)}
        </ul>
      ) : (
        <div className="ic-quota-table-wrap">
          <table className="ic-table" data-testid="quota-gate-history">
            <thead>
              <tr>
                <th>{translate('quota.pausedAtBeijing')}</th>
                <th>Agent</th>
                <th>{translate('quota.reason')}</th>
                <th>{translate('quota.resumption')}</th>
              </tr>
            </thead>
            <tbody>
              {gate.history.slice(0, 10).map(h => {
                const reason = kernelText(h.reason)
                return (
                  <tr key={h.id}>
                    <td className="ic-mono">{formatShanghaiTime(h.pausedAt, { includeSeconds: true })}</td>
                    <td>{h.agentName}</td>
                    <td title={reason}>{reason.length > 60 ? `${reason.slice(0, 60)}…` : reason}</td>
                    <td title={kernelText(h.resumeNote)}>
                      {h.resumedAt ? `${resumedByLabel(h.resumedBy)} · ${formatShanghaiTime(h.resumedAt, { includeSeconds: true })}` : translate('quota.paused')}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// #74 Compliance warning: summary line plus the full text behind a disclosure. Never blocks an action.
function PolicyNotice({ notice, testId }) {
  if (!notice) return null
  return (
    <details className="ic-quota-notice" data-testid={testId} data-risk={notice.risk}>
      <summary>
        <AlertTriangle size={13} strokeWidth={1.8} aria-hidden="true" />
        <span className="ic-quota-notice-summary">{notice.summary}</span>
        <span className="ic-quota-notice-more">
          <span className="is-closed">{translate('quota.policyNoticeMore')}</span>
          <span className="is-open">{translate('quota.policyNoticeLess')}</span>
          <ChevronRight size={13} aria-hidden="true" />
        </span>
      </summary>
      <p>{notice.detail}</p>
    </details>
  )
}

const AGENT_ICONS = {
  codex: Terminal, hermes: Orbit, claude: Asterisk, kimi: Moon,
  antigravity: Rocket, gemini: OrbitSparkIcon, grok: Zap, deepseek: Waves,
}

function DetectedSources({ providers, saving, onAdd, onCustom }) {
  const [sources, setSources] = useState(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    rpc('list-detected-quota-sources', {}).then(result => {
      if (active) setSources(result.sources)
    }).catch(() => {
      if (active) setFailed(true)
    })
    return () => { active = false }
  }, [])

  const added = new Set(providers.map(p => p.provider.trim().toLowerCase()))
  return (
    <>
      <div className="ic-modal-body ic-quota-discovery">
        <div className="ic-quota-detect-head">
          <h3>{translate('quota.detectedAgents')}</h3>
          {sources?.length > 0 && (
            <span className="ic-quota-local"><ShieldCheck size={14} />{translate('quota.detectedOnly')}</span>
          )}
        </div>
        {failed ? (
          <div role="alert" className="ic-hint">{translate('quota.detectionFailed')}</div>
        ) : !sources ? (
          <div role="status" className="ic-hint">{translate('quota.detecting')}</div>
        ) : !sources.length ? (
          <div className="ic-quota-no-agents" data-testid="quota-detect-empty">
            <Monitor size={32} strokeWidth={1.5} />
            <strong>{translate('quota.noLocalAgents')}</strong>
            <div className="ic-hint">{translate('quota.manualHint')}</div>
          </div>
        ) : (
          <ul className="ic-quota-sources">
            {sources.map(source => {
              const { provider, label, harness, cliPath, credentialHint } = source
              const Icon = AGENT_ICONS[provider] || Terminal
              const exists = added.has(provider)
              const notice = quotaPolicyNotice(source)
              return (
                <li key={provider} data-testid={`quota-source-${provider}`}>
                  <span className="ic-quota-source-icon" aria-hidden="true"><Icon size={20} strokeWidth={1.8} /></span>
                  <div className="ic-quota-source-info">
                    <div><strong>{label}</strong>{harness && <code>{harness}</code>}</div>
                    <div className="ic-hint">
                      {cliPath && <span>{translate('quota.localCli', { path: cliPath })}</span>}
                      {credentialHint && <span>{translate('quota.localFile', { path: credentialHint })}</span>}
                    </div>
                    <PolicyNotice notice={notice} testId={`quota-source-notice-${provider}`} />
                  </div>
                  <button type="button" className="ic-btn" disabled={saving || exists}
                    data-testid={`quota-add-${provider}`}
                    onClick={() => onAdd({ provider, label, harness, authMode: 'native', enabled: true, detected: true })}>
                    {exists ? <Check size={14} /> : <Plus size={14} />}
                    {exists ? translate('quota.alreadyAdded') : translate('quota.addSource')}
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
      <div className="ic-modal-foot ic-quota-custom-foot">
        <span className="ic-hint">{translate('quota.localOnly')}</span>
        <button type="button" className="ic-btn" disabled={saving} onClick={onCustom} data-testid="quota-custom">
          <SlidersHorizontal size={14} />
          {failed || sources?.length === 0 ? translate('quota.manualAdd') : translate('quota.customAdd')}
        </button>
      </div>
    </>
  )
}

function QuotaProviderForm({ row, onSave, saving, onBack, onClose, dirtyRef }) {
  const [form, setForm] = useState(() => ({ ...providerFormFromRow(row), apiKey: '', clearApiKey: false, extraHeaders: '' }))
  const [opened] = useState(form)
  const dirty = isChanged(form, opened)
  useHoldPage(`quota-form:${row?.id || 'new'}`, dirty) // #481 the other method hides the fields of this one
  useLayoutEffect(() => {
    dirtyRef.current = dirty
    return () => { dirtyRef.current = false }
  }, [dirty, dirtyRef])
  const [fileMode, setFileMode] = useState(false)
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }))
  const handleSubmit = e => {
    e.preventDefault()
    const payload = toSavePayload(form)
    if (!row) payload[fileMode ? 'baseUrl' : 'credentialPath'] = ''
    if (!fileMode && form.extraHeaders.trim() && !form.clearApiKey) payload.extraHeaders = form.extraHeaders.trim()
    onSave(payload)
  }

  return (
    <form onSubmit={handleSubmit}>
      <div className="ic-modal-body ic-quota-form">
        {!row && (
          <button type="button" className="ic-btn ghost sm ic-quota-back" onClick={onBack}>
            <ArrowLeft size={14} />{translate('quota.backToDetected')}
          </button>
        )}
        <label className="ic-field">
          <span className="ic-label">{row ? translate('project.displayName') : translate('quota.monitorName')}</span>
          <input className="ic-input" value={form.label} onChange={e => set('label', e.target.value)}
            placeholder={translate('quota.eGMoonshotKimi')} required data-testid="quota-form-label" />
        </label>
        {!row && (
          <div className="ic-quota-method" role="group" aria-label={translate('quota.monitorSource')}>
            {[false, true].map(file => (
              <button type="button" key={String(file)} aria-pressed={fileMode === file}
                data-testid={file ? 'quota-method-file' : 'quota-method-url'}
                onClick={() => {
                  if (file !== fileMode) {
                    setFileMode(file)
                    set('authMode', file ? 'native' : 'custom')
                  }
                }}>
                {file ? <FileKey size={15} /> : <Link2 size={15} />}
                {file ? translate('quota.fileOption') : translate('quota.urlOption')}
              </button>
            ))}
          </div>
        )}
        {(row || !fileMode) && (
          <label className="ic-field">
            <span className="ic-label">{row ? translate('quota.baseUrlOptional') : translate('quota.endpointUrl')}</span>
            <input className="ic-input ic-mono" type={row ? 'text' : 'url'} required={!row}
              value={form.baseUrl} onChange={e => set('baseUrl', e.target.value)}
              placeholder="https://example.com/quota" data-testid="quota-form-url" />
          </label>
        )}
        {(row || fileMode) && (
          <label className="ic-field">
            <span className="ic-label">{translate('quota.localCredentialPathReadOnlySupports')}</span>
            <input className="ic-input ic-mono" required={!row} value={form.credentialPath}
              onChange={e => set('credentialPath', e.target.value)} placeholder="~/.config/.../credentials.json" data-testid="quota-form-path" />
          </label>
        )}
        <details className="ic-quota-advanced" data-testid="quota-advanced">
          <summary><ChevronRight size={16} />{translate('quota.advanced')}</summary>
          <div className="ic-grid-2">
            <label className="ic-field">
              <span className="ic-label">{translate('quota.providerId')}</span>
              <input className="ic-input ic-mono" value={form.provider} onChange={e => set('provider', e.target.value)}
                placeholder="custom" data-testid="quota-form-provider" />
            </label>
            <label className="ic-field">
              <span className="ic-label">{translate('quota.linkedHarnessOptional')}</span>
              <input className="ic-input ic-mono" value={form.harness} onChange={e => set('harness', e.target.value)}
                placeholder="hermes-acp" data-testid="quota-form-harness" />
            </label>
            <label className="ic-field">
              <span className="ic-label">{translate('quota.authentication')}</span>
              <select className="ic-select" value={form.authMode} onChange={e => set('authMode', e.target.value)} data-testid="quota-form-auth">
                {AUTH_MODE_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </label>
            <label className="ic-field">
              <span className="ic-label">{translate('quota.secretLabel')}</span>
              <input type="password" autoComplete="off" className="ic-input ic-mono"
                value={form.apiKey} disabled={form.clearApiKey} onChange={e => set('apiKey', e.target.value)}
                placeholder={row?.hasApiKey ? translate('quota.keepStored') : translate('quota.skOauthTokenOptional')}
                data-testid="quota-form-apikey" />
            </label>
          </div>
          {!fileMode && (
            <label className="ic-field">
              <span className="ic-label">
                {translate('quota.extraHeaders')}
                {row?.hasExtraHeaders && <span className="ic-badge">{translate('quota.headersStored')}</span>}
              </span>
              <textarea className="ic-textarea ic-mono" rows={2} autoComplete="off" spellCheck={false}
                value={form.extraHeaders} disabled={form.clearApiKey} onChange={e => set('extraHeaders', e.target.value)}
                placeholder="X-Project: example" data-testid="quota-form-headers" />
            </label>
          )}
          {(row?.hasApiKey || row?.hasExtraHeaders) && (
            <label className="ic-row ic-hint">
              <input type="checkbox" checked={form.clearApiKey} onChange={e => set('clearApiKey', e.target.checked)} data-testid="quota-form-clear-key" />
              {translate('quota.clearSecrets')}
            </label>
          )}
        </details>
      </div>
      <div className="ic-modal-foot">
        <span className="ic-hint">{translate('quota.saveOnly')}</span>
        <button type="button" className="ic-btn" onClick={onClose}>{translate('common.cancel')}</button>
        <button type="submit" className="ic-btn primary" disabled={saving || !form.label.trim() || (fileMode && !form.credentialPath.trim())} data-testid="quota-form-save">
          {saving ? translate('common.saving') : translate('common.save')}
        </button>
      </div>
    </form>
  )
}

function QuotaProviderModal({ open, row, providers, onSaved, onClose, notify }) {
  const [custom, setCustom] = useState(false)
  const [saving, setSaving] = useState(false)
  const { mounted, closing, onAnimationEnd } = usePresence(open, 150, 'ic-modal-exit')
  const shownRow = useRetainedValue(row, Boolean(open))
  const shownCustom = useRetainedValue(custom, Boolean(open))
  const dirtyRef = useRef(false)
  const { confirmDiscard, dialog: discardDialog } = useConfirm()
  const leaveForm = async exit => {
    if (!saving && (!dirtyRef.current || await confirmDiscard())) exit()
  }
  const requestClose = () => leaveForm(onClose)
  useBackLayer(open, LAYER.dialog, requestClose)
  const dialogRef = useRef(null)
  useDialogFocus(dialogRef, { open: Boolean(open), onEscape: requestClose })

  useEffect(() => {
    if (open) setCustom(false)
  }, [open, row?.id])

  if (!mounted) return null
  const title = shownRow ? translate('quota.editQuotaMonitor') : shownCustom ? translate('quota.customMonitor') : translate('quota.addQuotaMonitor')
  const save = async payload => {
    setSaving(true)
    try {
      const { provider } = await rpc('save-quota-provider', shownRow ? payload : { ...payload, manualOnly: true })
      notify?.(shownRow ? translate('quota.saved', { label: payload.label }) : translate('quota.quotaMonitorAdded'), 'success')
      await onSaved(shownRow ? null : provider.id)
      onClose()
    } catch (err) {
      if (err.status === 409) await onSaved()
      const message = err.status === 409 ? translate('quota.alreadyAdded')
        : err.status === 400 && payload.extraHeaders ? translate('quota.invalidHeaders') : String(err.message || err)
      notify?.(message, 'error')
    } finally {
      setSaving(false)
    }
  }
  return (
    <div
      className={`ic-backdrop${closing ? ' is-closing' : ''}`}
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      onClick={requestClose}
    >
      <div
        ref={dialogRef}
        className={`ic-modal ic-quota-modal${closing ? ' is-closing' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={e => e.stopPropagation()}
        onAnimationEnd={onAnimationEnd}
        data-testid="quota-provider-modal"
        data-presence={closing ? 'closing' : 'open'}
      >
        <div className="ic-modal-head">
          <div className="ic-modal-title">
            {shownRow ? <Pencil size={16} /> : <Plus size={16} />}
            <span>{title}</span>
          </div>
          <button type="button" className="ic-btn icon ghost" disabled={saving} onClick={requestClose} aria-label={translate('common.close')}>
            <X size={16} />
          </button>
        </div>
        {shownRow || shownCustom ? (
          <QuotaProviderForm key={shownRow?.id || 'custom'} row={shownRow} onSave={save} saving={saving}
            dirtyRef={dirtyRef} onClose={requestClose} onBack={() => leaveForm(() => setCustom(false))} />
        ) : (
          <DetectedSources providers={providers} saving={saving} onAdd={save} onCustom={() => setCustom(true)} />
        )}
      </div>
      {discardDialog}
    </div>
  )
}

function ProviderCard({ row, readOnly, rpcError, probing, confirmingDelete, nowMs, onProbe, onEdit, onToggle, onDelete }) {
  const d = describeQuotaProvider(row, null, rpcError)
  const unchecked = !d.checkedAt && !rpcError && !row.status?.status
  const deletable = !isBuiltinQuotaProvider(row)
  const notice = quotaPolicyNotice(row)
  const resetInfo = formatResetCountdown(d.resetAt, nowMs)
  const resetAbs = d.resetAt ? formatShanghaiTime(d.resetAt) : ''
  return (
    <div className={`ic-stat-box ic-quota-provider is-${d.tone}`} id={`quota-provider-${d.id}`} data-testid={`quota-provider-${d.id}`}>
      <div className="ic-between ic-quota-provider-head">
        <strong className="ic-quota-provider-name" title={d.name}>{d.name}</strong>
        <span className={`ic-badge ${TONE_BADGE[d.tone] || ''}`} data-testid={`quota-provider-status-${d.id}`}>{unchecked ? translate('quota.unchecked') : d.statusLabel}</span>
      </div>
      <div className="ic-hint ic-mono ic-quota-provider-meta" title={d.meta}>{d.meta}</div>
      {d.balance && (
        <div className="ic-quota-balance-box" data-testid={`quota-provider-balance-${d.id}`}>
          <div className="ic-quota-balance-val">{d.balance}</div>
          {d.balanceDetail && <div className="ic-quota-balance-detail">{d.balanceDetail}</div>}
        </div>
      )}
      {d.windows.length > 0 && (
        <div className="ic-quota-windows" data-testid={`quota-provider-windows-${d.id}`}>
          {d.windows.map(w => {
            const winReset = w.resetAt ? formatResetCountdown(w.resetAt, nowMs) : null
            const winAbs = w.resetAt ? formatShanghaiTime(w.resetAt) : ''
            return (
              <div key={w.id} className="ic-quota-win-row">
                <div className="ic-between ic-quota-win-head">
                  <span className="ic-quota-win-name">{w.name}</span>
                  <span className="ic-mono ic-quota-win-val">{w.display}</span>
                </div>
                {w.remainingPct !== null && w.usageReported && (
                  <div className="ic-quota-win-bar" aria-hidden="true">
                    <div
                      className={`ic-quota-win-fill is-${w.tone}`}
                      style={{ width: `${Math.max(3, Math.min(100, w.remainingPct))}%` }}
                    />
                  </div>
                )}
                {winReset && (
                  <div
                    className={`ic-mono ic-quota-win-reset is-${winReset.status}`}
                    title={winAbs || undefined}
                    data-testid={`quota-window-reset-${d.id}-${w.id}`}
                  >
                    {winReset.text}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
      {d.paceSummary && (
        <div
          className={`ic-quota-pace${d.paceAhead ? ' is-warn' : ''}`}
          role={d.paceAhead ? 'status' : undefined}
          data-testid={`quota-provider-pace-${d.id}`}
        >
          {d.paceAhead && <AlertTriangle size={13} strokeWidth={1.8} aria-hidden="true" />}
          {d.paceSummary}
        </div>
      )}
      {d.stale && d.lastValidCheckedAt > 0 && (
        <div className="ic-quota-stale-hint">
          {translate('quota.lastValidSnapshot')}{formatShanghaiTime(d.lastValidCheckedAt, { includeSeconds: true })}{translate('punctuation.close')}
        </div>
      )}
      {!unchecked && <dl className="ic-quota-facts">
        <dt>{translate('quota.remainingLimit')}</dt>
        <dd>{d.remainingText}</dd>
        <dt>{translate('quota.resetTime')}</dt>
        <dd
          className={`ic-mono ic-quota-reset-val is-${resetInfo.status}`}
          title={resetAbs || undefined}
          data-testid={`quota-provider-reset-${d.id}`}
        >
          <span>{resetInfo.text}</span>
          {resetAbs && <span className="ic-quota-reset-abs">({resetAbs})</span>}
        </dd>
        <dt>{translate('quota.lastChecked')}</dt>
        <dd className="ic-mono">{d.checkedAt ? formatShanghaiTime(d.checkedAt, { includeSeconds: true }) : translate('quota.neverChecked')}</dd>
        {(d.source || d.accountHint || d.plan) && !d.problem && (
          <>
            <dt>{translate('quota.source')}</dt>
            <dd>{[d.source, d.accountHint, d.plan].filter(Boolean).join(' · ')}</dd>
          </>
        )}
      </dl>}
      <PolicyNotice notice={notice} testId={`quota-provider-notice-${d.id}`} />
      {d.note && !d.problem && <div className="ic-hint" style={{ fontSize: 'var(--fs-xs)' }}>{d.note}</div>}
      {d.problem && (
        <div className="ic-quota-problem" role="status" data-testid={`quota-provider-problem-${d.id}`}>
          <AlertTriangle size={13} strokeWidth={1.8} />
          <div>
            <div className="ic-quota-problem-reason">{d.problem.reason}</div>
            {d.problem.remedy && <div className="ic-quota-problem-remedy">{translate('quota.suggestion')}{d.problem.remedy}</div>}
          </div>
        </div>
      )}
      <div className="ic-quota-provider-acts">
        <div className="ic-quota-probe">
          <button type="button" className={`ic-btn sm ${unchecked ? 'primary' : ''}`} onClick={() => onProbe(row)} disabled={probing}
            data-testid={`quota-provider-refresh-${d.id}`} aria-describedby={`quota-warning-${d.id}`}>
            <RefreshCw size={13} className={probing ? 'ic-spin' : ''} />
            {probing ? translate('quota.refreshing') : unchecked ? translate('quota.checkNow') : translate('agents.refresh')}
          </button>
          <span className={`ic-hint ${notice ? 'ic-quota-probe-risk' : ''}`} id={`quota-warning-${d.id}`}
            data-testid={`quota-provider-probe-warning-${d.id}`}>
            {notice && <AlertTriangle size={12} strokeWidth={1.8} aria-hidden="true" />}
            {notice ? notice.probe : translate('quota.probeWarning')}
          </span>
        </div>
        {!readOnly && <>
        <button
          type="button"
          className={`ic-btn sm ic-quota-toggle-btn ${row.enabled ? 'is-on' : ''}`}
          onClick={() => onToggle(row)}
          title={row.enabled ? translate('quota.hideFromTheQuotaBar') : translate('quota.enableAndShowInTheQuota')}
        >
          {row.enabled ? translate('quota.onBar') : translate('quota.addToBar')}
        </button>
        <button type="button" className="ic-btn sm" onClick={() => onEdit(row)} data-testid={`quota-provider-edit-${d.id}`}>
          <Pencil size={12} />
          <span>{translate('common.edit')}</span>
        </button>
        {deletable && (
          <button
            type="button"
            className={`ic-btn sm ${confirmingDelete ? 'danger' : 'icon ghost'}`}
            onClick={() => onDelete(row.id)}
            title={confirmingDelete ? translate('quota.clickAgainToDelete') : translate('common.delete')}
            aria-label={translate('quota.deleteProvider', { name: d.name })}
            data-testid={`quota-provider-delete-${d.id}`}
          >
            {confirmingDelete ? translate('common.confirmDelete') : <Trash2 size={13} style={{ color: 'var(--status-danger)' }} />}
          </button>
        )}
        </>}
      </div>
    </div>
  )
}

/**
 * #78 额度与用量: primary-nav page that owns everything quota related (formerly the quota half of
 * Settings → 运行环境). Same RPCs as before: list-quota-providers, refresh-all-quotas,
 * refresh-quota-provider, save-quota-provider, delete-quota-provider, get-token-usage, get-diagnostics (quota gate).
 */
export default function QuotaView({ state, readOnly = false, phone = false, focus = null, notify, onStateUpdated, autoRefreshError, onQuotaResult, onResumePause }) {
  const [listed, setListed] = useState([])
  const providers = listed.length ? mergeQuotaRows(listed, { providers: state?.quotaProviders }) : state?.quotaProviders || []
  const interval = state?.settings?.quotaAutoRefreshMin ?? 15
  const options = [0, 5, 10, 15, 20, 30]
  const [savingInterval, setSavingInterval] = useState(false)
  const [rowErrors, setRowErrors] = useState({})
  const [usage, setUsage] = useState(null)
  const [usageRange, setUsageRange] = useState('7d')
  const [usageLoading, setUsageLoading] = useState(false)
  const [gate, setGate] = useState(null)
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [loading, setLoading] = useState(false)
  const [probingAll, setProbingAll] = useState(false)
  const [allError, setAllError] = useState('')
  const [probingIds, setProbingIds] = useState({})
  const [modal, setModal] = useState({ open: false, row: null })
  const [confirmDeleteId, setConfirmDeleteId] = useState('')
  const [nowMs, setNowMs] = useState(() => Date.now())
  const loadSeqRef = useRef(0)
  const usageSeqRef = useRef(0)
  const usageRangeRef = useRef(usageRange)
  const committedUsageRangeRef = useRef(usageRange)
  const mountedRef = useRef(true)
  const deleteTimerRef = useRef(null)
  const addedId = useRef(null)
  const scrollRef = useRef(null)

  // The banner's 「查看额度」 leads to the gate, the last card of the page. The cards above it can still change their
  // height, so the page stays with it until the user takes over.
  useEffect(() => {
    const scroller = scrollRef.current
    const card = loaded && focus && scroller.querySelector(`[data-testid="${focus.id}"]`)
    if (!card) return undefined
    const watch = new ResizeObserver(() => scroller.scrollTo({
      top: scroller.scrollTop + card.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 8,
      behavior: isReducedMotion() ? 'auto' : 'smooth',
    }))
    watch.observe(scroller.firstElementChild)
    const release = () => watch.disconnect()
    for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) window.addEventListener(type, release, { passive: true })
    return () => {
      release()
      for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) window.removeEventListener(type, release)
    }
  }, [focus, loaded])

  useEffect(() => {
    if (modal.open || !addedId.current) return
    document.getElementById(`quota-provider-${addedId.current}`)?.scrollIntoView({ block: 'nearest' })
    addedId.current = null
  }, [modal.open])

  useEffect(() => {
    usageRangeRef.current = usageRange
  }, [usageRange])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current)
    }
  }, [])

  const hasAnyReset = providers.some(p => {
    const st = p?.status
    if (!st || typeof st !== 'object') return false
    if (quotaResetAt(st) > 0) return true
    return Array.isArray(st.windows) && st.windows.some(w => Boolean(w?.resetAt || w?.resetsAt))
  })

  useEffect(() => {
    if (!hasAnyReset) return undefined
    const sync = () => setNowMs(Date.now())
    sync()
    const timer = window.setInterval(sync, 15_000)
    const onVisibility = () => {
      if (document.visibilityState === 'visible') sync()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('focus', sync)
    window.addEventListener('pageshow', sync)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('focus', sync)
      window.removeEventListener('pageshow', sync)
    }
  }, [hasAnyReset])

  const syncAppState = useCallback(async () => {
    if (!onStateUpdated) return
    try {
      const next = await rpc('get-state', {})
      if (mountedRef.current) onStateUpdated(next)
    } catch {}
  }, [onStateUpdated])

  const loadAll = useCallback(async ({ quiet = false } = {}) => {
    const seq = ++loadSeqRef.current
    const uSeq = ++usageSeqRef.current
    const reqRange = usageRangeRef.current
    if (!quiet) {
      setLoading(true)
      setAllError('')
      setRowErrors({})
    }
    try {
      const [qp, u, g] = await Promise.all([
        rpc('list-quota-providers', {}),
        rpc('get-token-usage', { range: reqRange }),
        rpc('get-quota-gate', {}).catch(() => null),
      ])
      if (!mountedRef.current || seq !== loadSeqRef.current) return
      // The empty database returns synthetic presets without timestamps. Only stored rows are monitors.
      setListed((qp?.providers || []).filter(p => p.createdAt != null))
      if (uSeq === usageSeqRef.current) {
        committedUsageRangeRef.current = reqRange
        setUsage(u || null)
      }
      if (g?.quotaGate) setGate(g.quotaGate)
      setNowMs(Date.now())
      setLoadError('')
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return
      if (uSeq === usageSeqRef.current) {
        usageRangeRef.current = committedUsageRangeRef.current
        setUsageRange(committedUsageRangeRef.current)
      }
      const msg = String(err?.message || err)
      setLoadError(msg)
      if (!quiet) notify?.(msg, 'error')
    } finally {
      if (mountedRef.current) {
        if (uSeq === usageSeqRef.current) setUsageLoading(false)
        if (seq === loadSeqRef.current) {
          setLoading(false)
          setLoaded(true)
        }
      }
    }
  }, [notify])

  const handleChangeUsageRange = useCallback(async nextRange => {
    if (nextRange === usageRangeRef.current && usageLoading) return
    setUsageRange(nextRange)
    usageRangeRef.current = nextRange
    const uSeq = ++usageSeqRef.current
    setUsageLoading(true)
    try {
      const u = await rpc('get-token-usage', { range: nextRange })
      if (!mountedRef.current || uSeq !== usageSeqRef.current) return
      committedUsageRangeRef.current = nextRange
      setUsage(u || null)
    } catch (err) {
      if (!mountedRef.current || uSeq !== usageSeqRef.current) return
      usageRangeRef.current = committedUsageRangeRef.current
      setUsageRange(committedUsageRangeRef.current)
      notify?.(String(err?.message || err), 'error')
    } finally {
      if (mountedRef.current && uSeq === usageSeqRef.current) setUsageLoading(false)
    }
  }, [notify, usageLoading])

  useEffect(() => {
    loadAll()
  }, [loadAll])
  useLiveRefresh(() => loadAll({ quiet: true }))

  const handleRefreshAll = async () => {
    setProbingAll(true)
    setAllError('')
    try {
      const res = await rpc('refresh-all-quotas', {})
      if (!mountedRef.current) return
      const { probes: updated = [], errors = [] } = res
      onQuotaResult(res)
      setRowErrors(Object.fromEntries(errors.map(({ id }) => [id, translate('quota.noRefreshResult')])))
      setNowMs(Date.now())
      await syncAppState()
      if (!mountedRef.current) return
      if (errors.length) {
        notify?.(translate('quota.refreshWithErrors', { count: updated.length, failed: errors.length }), 'error')
      } else {
        notify?.(translate('quota.refreshedQuotaMonitors', { count: updated.length }), 'success')
      }
    } catch (err) {
      if (!mountedRef.current) return
      const msg = String(err?.message || err)
      setAllError(msg)
      notify?.(translate('quota.refreshFailedForAllMonitors', { msg }), 'error')
    } finally {
      if (mountedRef.current) setProbingAll(false)
    }
  }

  const handleProbeSingle = async p => {
    setProbingIds(prev => ({ ...prev, [p.id]: true }))
    try {
      const res = await rpc('refresh-quota-provider', { id: p.id, provider: p.provider, label: p.label, credentialPath: p.credentialPath, baseUrl: p.baseUrl })
      onQuotaResult({ providers: res.provider ? [res.provider] : [], probes: res.probe ? [{ ...res.probe, id: p.id }] : [] })
      setRowErrors(prev => {
        const next = { ...prev }
        delete next[p.id]
        return next
      })
      setNowMs(Date.now())
      await syncAppState()
      notify?.(translate('quota.refreshed', { label: quotaName(p) || p.provider }), 'success')
    } catch (err) {
      const msg = String(err?.message || err)
      setRowErrors(prev => ({ ...prev, [p.id]: msg }))
      notify?.(translate('quota.failedToRefresh', { label: quotaName(p) || p.provider, msg }), 'error')
    } finally {
      setProbingIds(prev => {
        const next = { ...prev }
        delete next[p.id]
        return next
      })
    }
  }

  const handleToggleEnabled = async p => {
    try {
      const nextEnabled = !Boolean(p.enabled)
      await rpc('save-quota-provider', toSavePayload({ ...providerFormFromRow(p), authMode: p.authMode || 'native', enabled: nextEnabled }))
      await loadAll()
      await syncAppState()
      notify?.(nextEnabled ? translate('quota.addedToTheQuotaBar', { label: quotaName(p) || p.provider }) : translate('quota.hidFromTheQuotaBar', { label: quotaName(p) || p.provider }), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    }
  }

  const handleDeleteProvider = async id => {
    if (confirmDeleteId !== id) {
      setConfirmDeleteId(id)
      if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current)
      deleteTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setConfirmDeleteId(cur => (cur === id ? '' : cur))
      }, 3500)
      return
    }
    if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current)
    setConfirmDeleteId('')
    try {
      await rpc('delete-quota-provider', { id })
      await loadAll()
      await syncAppState()
      notify?.(translate('quota.quotaMonitorRemoved'), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    }
  }

  const autoMessage = typeof autoRefreshError === 'number'
    ? translate('quota.autoPartial', { count: autoRefreshError }) : autoRefreshError
  const problem = allError || loadError || autoMessage
  return (
    <div className="ic-page-scroll" data-testid="quota-view" ref={scrollRef}>
      <div className="ic-page-inner">
        <div className="ic-between ic-quota-page-head">
          <div>
            <div className="ic-page-head-text">
              <h1 className="ic-page-title">{translate('nav.quota')}</h1>
              <div className="ic-hint">{translate('quota.manageCredentialsRefreshQuotaChecksReview')}</div>
            </div>
            {!readOnly && <label className="ic-row ic-quota-auto">
              <span>{translate('quota.autoRefresh')}</span>
              <select className="ic-select sm" style={{ width: 'auto' }} data-testid="quota-auto-refresh"
                title={translate('quota.autoRefreshVisibleOnly')} disabled={savingInterval} value={interval} onChange={async e => {
                  const quotaAutoRefreshMin = Number(e.target.value)
                  setSavingInterval(true)
                  try {
                    const saved = await rpc('save-settings', { quotaAutoRefreshMin })
                    onStateUpdated(saved.state)
                  } catch (err) {
                    notify?.(String(err?.message || err), 'error')
                  } finally {
                    setSavingInterval(false)
                  }
                }}>
                {!options.includes(interval) && <option value={interval}>{translate('quota.autoRefreshMinutes', { count: interval })}</option>}
                {options.map(n => <option key={n} value={n}>{n ? translate('quota.autoRefreshMinutes', { count: n }) : translate('quota.autoRefreshOff')}</option>)}
              </select>
              <span className="ic-hint">{translate('quota.autoRefreshVisibleOnly')}</span>
            </label>}
          </div>
          <div className="ic-row ic-quota-page-acts">
            <button type="button" className="ic-btn" onClick={loadAll} disabled={loading} data-testid="quota-reload"
              aria-label={loading ? translate('quota.reading') : translate('quota.reload')}>
              <RefreshCw size={14} className={loading ? 'ic-spin' : ''} />
              <span className="ic-quota-reload-text">{loading ? translate('quota.reading') : translate('quota.reload')}</span>
            </button>
            <button type="button" className="ic-btn primary" onClick={handleRefreshAll}
              disabled={probingAll || !providers.some(p => p.lastCheckedAt || !p.id.startsWith('qp-manual-'))}
              aria-label={probingAll ? translate('quota.refreshing') : translate('quota.refreshAll')}
              title={translate('quota.bulkHint')} data-testid="quota-refresh-all">
              <Gauge size={14} className={probingAll ? 'ic-spin' : ''} />
              <span className="ic-quota-refresh-text">{probingAll ? translate('quota.refreshing') : translate('quota.refreshAll')}</span>
            </button>
          </div>
        </div>

        {problem && (
          <div className="ic-quota-problem is-banner" role="alert" data-testid="quota-page-error">
            <AlertTriangle size={14} strokeWidth={1.8} />
            <div>
              <div className="ic-quota-problem-reason">{allError ? translate('quota.refreshFailedForAllMonitors', { msg: allError }) : loadError ? translate('quota.readFailed', { loadError }) : translate('quota.autoFailed', { msg: autoMessage })}</div>
              <div className="ic-quota-problem-remedy">{translate('quota.suggestion')}{quotaFailureRemedy(problem)}</div>
            </div>
          </div>
        )}

        <div className="ic-card ic-quota-monitors" data-testid="quota-providers-card">
          <div className="ic-card-head">
            <div className="ic-card-title">
              <Gauge size={16} style={{ color: 'var(--text-heading)' }} />
              {translate('quota.quotaMonitors')} {providers.length > 0 && <span className="ic-badge">{providers.length}</span>}
            </div>
            {!readOnly && providers.length > 0 && (
              <button type="button" className="ic-btn sm" onClick={() => setModal({ open: true, row: null })} data-testid="quota-add-provider">
                <Plus size={13} />
                {translate('quota.addProvider')}
              </button>
            )}
          </div>
          {!loaded ? (
            <div className="ic-hint">{translate('quota.loadingMonitors')}</div>
          ) : providers.length === 0 ? (
            <div className="ic-dashed-card compact ic-empty-state" data-testid="quota-empty">
              <NoQuotaIllustration size={72} />
              <div className="ic-dashed-title">{translate('quota.noQuotaMonitorsYet')}</div>
              {!readOnly && <><p className="ic-dashed-desc">{translate('quota.startLocal')}</p>
              <div className="ic-empty-actions">
                <button type="button" className="ic-btn primary" onClick={() => setModal({ open: true, row: null })} data-testid="quota-add-first">
                  <Plus size={14} />
                  {translate('quota.addFirstMonitor')}
                </button>
              </div></>}
            </div>
          ) : (
            <div className="ic-quota-provider-grid">
              {providers.map(p => (
                <ProviderCard
                  key={p.id}
                  row={p}
                  readOnly={readOnly}
                  rpcError={rowErrors[p.id] || ''}
                  probing={Boolean(probingIds[p.id]) || probingAll}
                  confirmingDelete={confirmDeleteId === p.id}
                  nowMs={nowMs}
                  onProbe={handleProbeSingle}
                  onEdit={row => setModal({ open: true, row })}
                  onToggle={handleToggleEnabled}
                  onDelete={handleDeleteProvider}
                />
              ))}
            </div>
          )}
        </div>

        <TokenUsageDashboard
          phone={phone}
          usage={usage}
          range={usageRange}
          loading={usageLoading}
          onChangeRange={handleChangeUsageRange}
          agents={state?.agents || []}
          projects={state?.projects || []}
          harnesses={state?.harnesses || []}
        />

        <QuotaGateCard
          gate={gate}
          readOnly={readOnly}
          phone={phone}
          notify={notify}
          onResume={async agentId => {
            await onResumePause(agentId)
            await loadAll()
          }}
          onSaved={async () => {
            await loadAll()
            await syncAppState()
          }}
        />
      </div>

      <QuotaProviderModal
        open={modal.open}
        row={modal.row}
        providers={providers}
        onSaved={async id => {
          addedId.current = id
          await loadAll()
          await syncAppState()
        }}
        onClose={() => setModal({ open: false, row: null })}
        notify={notify}
      />
    </div>
  )
}
