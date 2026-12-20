import { kernelText } from '../lib/i18n/kernel.js'
import { t as translate } from '../lib/i18n/index.js'
import React, { useState } from 'react'
import { ArrowUpCircle, ChevronDown, ChevronRight, Copy, RefreshCw } from 'lucide-react'
import { copyTextSafe, rpc } from '../lib/api.js'
import { formatHarnessLabel } from '../lib/agent-avatar.js'
import EngineLogo from './EngineLogo.jsx'
import {
  HARNESS_UPDATE_UI,
  MATRIX_COLUMNS,
  capabilityLabel,
  groupHarnesses,
  harnessFollowDisabled,
  harnessFollowNotes,
  harnessRunningTitle,
  harnessUpdateView,
  harnessVersionLabel,
  nextStepCommand,
  protocolLabel,
} from '../lib/harness-matrix.js'

// #58/#65/#242: registered harnesses grouped by measured status, with local brand logos, protocol capabilities,
// official update checks/execution, and copyable next-step commands. Uninstalled engines stay dimmed and collapsed
// by default; "检测" runs probe-harness for one engine.
export default function HarnessMatrix({ harnesses = [], onStateUpdated, notify }) {
  const [probing, setProbing] = useState('')
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [updatingIds, setUpdatingIds] = useState(() => new Set())
  const [showMissing, setShowMissing] = useState(false)
  const groups = groupHarnesses(harnesses)
  const anyUpdating = harnesses.some(h => h?.status?.update?.state === 'updating') || updatingIds.size > 0

  const refreshAll = async () => {
    setRefreshingAll(true)
    try {
      const res = await rpc('refresh-harnesses', { force: true })
      if (res?.state) onStateUpdated?.(res.state)
      const count = Array.isArray(res?.models) ? res.models.length : 0
      notify?.(translate('app.refreshedLocalEnginesAndModelsModels', { value: count }), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setRefreshingAll(false)
    }
  }

  const checkUpdates = async () => {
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

  const updateOne = async id => {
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

  const probe = async id => {
    setProbing(id)
    try {
      const res = await rpc('probe-harness', { id })
      const st = res?.status || {}
      notify?.(translate('common.labelValue', { label: formatHarnessLabel(id, harnesses), value: st.state === 'available' ? translate('common.available') : (kernelText(st.reason) || st.state || translate('common.unchecked')) }), st.state === 'available' ? 'success' : 'warn')
      const state = await rpc('get-state', {})
      onStateUpdated?.(state)
    } catch (err) {
      notify?.(kernelText(String(err?.message || err)), 'error')
    } finally {
      setProbing('')
    }
  }

  const copy = async text => {
    const ok = await copyTextSafe(text)
    notify?.(ok ? translate('harnessMatrix.commandCopied') : translate('harnessMatrix.copyFailedSelectTextManually'), ok ? 'success' : 'error')
  }

  if (groups.length === 0) return <div className="ic-hint">{translate('harnessMatrix.noEnginesRegisteredHarnessesHarnessJson')}</div>

  return (
    <div className="ic-harness-matrix" data-testid="harness-matrix">
      <div className="ic-harness-toolbar">
        <span className="ic-hint">{translate('harnessMatrix.rescanLocalClisAndModelsWithout')}</span>
        <div className="ic-engine-toolbar-actions">
          <button
            type="button"
            className="ic-btn sm"
            disabled={checkingUpdates || refreshingAll || anyUpdating}
            onClick={checkUpdates}
            data-testid="harness-check-updates"
          >
            <ArrowUpCircle size={13} className={checkingUpdates ? 'ic-spin' : ''} />
            <span>{checkingUpdates ? HARNESS_UPDATE_UI.checkingUpdates : HARNESS_UPDATE_UI.checkUpdates}</span>
          </button>
          <button
            type="button"
            className="ic-btn sm"
            disabled={refreshingAll || Boolean(probing)}
            onClick={refreshAll}
            data-testid="harness-refresh-all"
          >
            <RefreshCw size={13} className={refreshingAll ? 'ic-spin' : ''} />
            <span>{refreshingAll ? translate('knowledge.scanning') : translate('harnessMatrix.rescan')}</span>
          </button>
        </div>
      </div>
      {harnessFollowDisabled(harnesses) && (
        <div className="ic-hint" data-testid="harness-follow-off">{translate('harnessMatrix.followOff')}</div>
      )}
      {groups.map(g => {
        const isMissing = g.state === 'not-installed'
        const collapsed = isMissing && !showMissing
        return (
          <div key={g.state} className={`ic-harness-group${isMissing ? ' is-missing' : ''}`} data-testid={`harness-group-${g.state}`}>
            {isMissing ? (
              <button
                type="button"
                className="ic-harness-group-toggle"
                aria-expanded={showMissing}
                onClick={() => setShowMissing(v => !v)}
              >
                {showMissing ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span className={`ic-badge ${g.tone}`}>{g.group}</span>
                <span className="ic-hint">{g.items.length} {translate('harnessMatrix.missingLocally')}</span>
              </button>
            ) : (
              <div className="ic-harness-group-head">
                <span className={`ic-badge ${g.tone}`}>{g.group}</span>
                <span className="ic-hint">{g.items.length} {translate('harnessMatrix.total')}</span>
              </div>
            )}
            {!collapsed && (
              <div className="ic-harness-table-wrap">
                <table className="ic-table ic-harness-table">
                  <colgroup>
                    <col className="ic-harness-col-name" />
                    {MATRIX_COLUMNS.map(c => <col key={c.key} className="ic-harness-col-cap" />)}
                    <col />
                    <col className="ic-harness-col-action" />
                  </colgroup>
                  <thead>
                    <tr>
                      <th>{translate('harnessMatrix.engineProtocol')}</th>
                      {MATRIX_COLUMNS.map(c => <th key={c.key}>{c.label}</th>)}
                      <th>{translate('common.description')}</th>
                      <th aria-label={translate('common.actions')} />
                    </tr>
                  </thead>
                  <tbody>
                    {g.items.map(h => {
                      const next = nextStepCommand(h)
                      const label = formatHarnessLabel(h.id, harnesses)
                      const reason = kernelText(String(h.status?.reason || ''))
                      const proto = protocolLabel(h)
                      const version = harnessVersionLabel(h)
                      const followNotes = harnessFollowNotes(h)
                      const upd = harnessUpdateView(h)
                      const modelCount = Number(h.status?.modelCount || 0)
                      const isRowProbing = probing === h.id || Boolean(h.status?.probing)
                      const isRowUpdating = upd?.state === 'updating' || updatingIds.has(h.id)
                      return (
                        <tr key={h.id} className={isMissing ? 'is-missing' : ''} data-testid={`harness-row-${h.id}`} data-state={g.state} data-update-state={upd?.state || ''}>
                          <td>
                            <div className="ic-harness-head">
                              <EngineLogo harnessId={h.id} engine={h.engine} vendor={h.vendor} name={label} size={22} missing={isMissing} testId={`harness-logo-${h.id}`} />
                              <div className="ic-harness-name">{label}</div>
                            </div>
                            <div className="ic-hint ic-mono" data-testid={`harness-version-${h.id}`} title={harnessRunningTitle(h) || undefined}>
                              {version}
                              {upd?.latestLabel ? ` ${upd.latestLabel}` : ''}
                              {modelCount > 0 ? translate('harnessMatrix.models', { first: (version || upd?.latestLabel) ? ' · ' : '', modelCount }) : ''}
                            </div>
                            <div className="ic-harness-badges">
                              <span className={`ic-badge ic-harness-proto${h.protocol === 'stream-json' ? ' info' : ''}`} data-protocol={h.protocol || 'acp'} title={proto.title}>{proto.text}</span>
                              {upd?.badge && (
                                <span
                                  className={`ic-badge ic-harness-proto ${upd.badge.tone}`}
                                  data-testid={`harness-update-badge-${h.id}`}
                                  data-update-state={upd.state}
                                  title={upd.badge.title || undefined}
                                >
                                  {upd.badge.text}
                                </span>
                              )}
                            </div>
                          </td>
                          {MATRIX_COLUMNS.map(c => {
                            const v = capabilityLabel(h.capabilities?.[c.key])
                            return <td key={c.key}><span className={`ic-badge ${v.tone}`} data-cap={c.key} title={v.title}>{v.text}</span></td>
                          })}
                          <td className="ic-harness-note">
                            {reason && <div className="ic-hint" title={reason}>{reason}</div>}
                            {upd?.detail && (
                              <div className={`ic-hint ic-harness-update-detail${upd.detail.tone ? ` is-${upd.detail.tone}` : ''}`} data-testid={`harness-update-note-${h.id}`} title={upd.detail.title}>
                                {upd.detail.text}
                                {upd.detail.outputTail && (
                                  <details className="ic-engine-update-log">
                                    <summary>{HARNESS_UPDATE_UI.viewOutput}</summary>
                                    <pre className="ic-mono">{upd.detail.outputTail}</pre>
                                  </details>
                                )}
                              </div>
                            )}
                            {upd?.manualCommand && (
                              <div className="ic-harness-cmd">
                                <span className="ic-harness-cmd-kind">{upd.manualCommand.kind}</span>
                                <code className="ic-mono" data-testid={`harness-manual-cmd-${h.id}`} title={upd.manualCommand.text}>
                                  {upd.manualCommand.text.split(' ').map((w, i) => <React.Fragment key={i}>{i > 0 ? ' ' : ''}<span className="ic-harness-word">{w}</span></React.Fragment>)}
                                </code>
                                <button type="button" className="ic-btn sm ghost" onClick={() => copy(upd.manualCommand.text)} title={translate('harnessMatrix.copyCommand', { kind: upd.manualCommand.kind })} aria-label={translate('harnessMatrix.copyCommand', { kind: upd.manualCommand.kind })}>
                                  <Copy size={13} />
                                </button>
                              </div>
                            )}
                            {followNotes.map(n => (
                              <div key={n.key} className="ic-hint" data-testid={`harness-follow-${h.id}-${n.key}`} title={n.title}>
                                <span className={`ic-badge ${n.tone}`}>{n.badge}</span> {n.text}
                              </div>
                            ))}
                            {next && (
                              <div className="ic-harness-cmd">
                                <span className="ic-harness-cmd-kind">{next.kind}</span>
                                <code className="ic-mono" data-testid={`harness-cmd-${h.id}`} title={next.text}>
                                  {next.text.split(' ').map((w, i) => <React.Fragment key={i}>{i > 0 ? ' ' : ''}<span className="ic-harness-word">{w}</span></React.Fragment>)}
                                </code>
                                <button type="button" className="ic-btn sm ghost" onClick={() => copy(next.text)} title={translate('harnessMatrix.copyCommand', { kind: next.kind })} aria-label={translate('harnessMatrix.copyCommand', { kind: next.kind })}>
                                  <Copy size={13} />
                                </button>
                              </div>
                            )}
                            {(next || g.state === 'error') && h.status?.note && <div className="ic-hint ic-harness-cmd-note">{kernelText(h.status.note)}</div>}
                          </td>
                          <td className="ic-harness-action">
                            <div className="ic-harness-action-stack">
                              {upd?.button && (
                                <button
                                  type="button"
                                  className={`ic-btn sm ${upd.button.primary ? 'primary' : ''}`}
                                  disabled={upd.button.disabled || isRowUpdating || checkingUpdates || isRowProbing}
                                  aria-busy={isRowUpdating || undefined}
                                  onClick={() => updateOne(h.id)}
                                  title={upd.button.title}
                                  data-testid={`harness-update-btn-${h.id}`}
                                >
                                  {isRowUpdating ? <RefreshCw size={13} className="ic-spin" /> : <ArrowUpCircle size={13} />}
                                  <span>{upd.button.label}</span>
                                </button>
                              )}
                              <button
                                type="button"
                                className="ic-btn sm"
                                disabled={Boolean(probing) || refreshingAll || isRowUpdating}
                                onClick={() => probe(h.id)}
                                data-testid={`harness-probe-${h.id}`}
                              >
                                <RefreshCw size={13} className={isRowProbing ? 'ic-spin' : ''} />
                                <span>{isRowProbing ? translate('harnessMatrix.checking') : (isMissing && h.status?.canProbePackage ? translate('harnessMatrix.testViaNpx') : translate('harnessMatrix.test'))}</span>
                              </button>
                            </div>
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
      })}
    </div>
  )
}
