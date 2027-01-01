import { Choice, AgentChoice } from './FormChoice.jsx'
import { SegmentedControl } from './affectui/segmented-control-clean.tsx'
import { Switch } from './affectui/switch-clean.tsx'
import { Checkbox } from './affectui/checkbox-clean.tsx'
import NumberField from './NumberField.jsx'
import { weekdays } from '../lib/usage-labels.js'
import { kernelText, scheduleDetail } from '../lib/i18n/kernel.js'
import { t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { CalendarClock, Check, ChevronDown, Pencil, Play, Plus, RefreshCw, Trash2, X } from 'lucide-react'
import { rpc } from '../lib/api.js'
import { imeGuardProps } from '../lib/ime.js'
import { SCHEDULE_PRESETS, activePresetId } from '../lib/schedule-presets.js'
import {
  RETRY_MODES,
  SCHEDULE_TARGET_OPTIONS,
  collectRecentRuns,
  formatScheduleRunAt,
  formatScheduleTime,
  normalizeScheduleTargetIds,
  resolveScheduleEditSelection,
  retryAfterFromForm,
  retryFormFromValue,
  retryPolicyLabel,
  runKindLabel,
  runResultLabel,
  scheduleNeedsReenableOffer,
  scheduleResultView,
  scheduleSelectView,
  scheduleTargetProblem,
  scheduleTargetView,
} from '../lib/schedule-view.js'
import { NoSchedulesIllustration } from './BrandIllustrations.jsx'
import { LoadFailed, LoadingState } from './LoadState.jsx'
import { useConfirm } from './ConfirmDialog.jsx'
import { usePresence } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import useLiveRefresh from './useLiveRefresh.js'
import useDialogFocus from './useDialogFocus.js'
import useHoldPage, { isChanged } from './useHoldPage.js'
import { topicDisplayTitle } from '../lib/topic-locator.js'

const FREQ_LABELS = {
  get hourly() { return translate('schedules.hourly') },
  get daily() { return translate('schedules.daily') },
  get weekly() { return translate('schedules.weekly') },
  get once() { return translate('schedules.once') },
}


export default function SchedulesView({ state, notify, phone = false, createRequested = false, onCreateHandled }) {
  const [expandedId, setExpandedId] = useState('')
  const Target = phone ? 'button' : 'div'
  const [schedules, setSchedules] = useState([])
  const [loading, setLoading] = useState(false)
  const [loaded, setLoaded] = useState(false) // the list has been read at least once
  const [loadError, setLoadError] = useState('')
  const [modalOpen, setModalOpen] = useState(false)
  const modalPresence = usePresence(modalOpen, 150, 'ic-modal-exit')
  const [editingId, setEditingId] = useState('')
  const [target, setTarget] = useState('card')
  const [topicId, setTopicId] = useState('')
  const [retryMode, setRetryMode] = useState('')
  const [retryTime, setRetryTime] = useState('06:00')
  const [todoId, setTodoId] = useState('')
  const [frequency, setFrequency] = useState('daily')
  const [hour, setHour] = useState(9)
  const [minute, setMinute] = useState(0)
  const [weekday, setWeekday] = useState(1)
  const [runAtIso, setRunAtIso] = useState('')
  const [agentId, setAgentId] = useState('')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  // Edit-session target facts: stale (original target archived / gone → placeholder),
  // extra (live target outside the loaded page), previousName, reenableOffer; plus the "save and re-enable" tick.
  const [targetEdit, setTargetEdit] = useState(null)
  const [reenable, setReenable] = useState(false)
  // #481 A preset or another target takes fields off the screen, and neither is a field itself.
  const form = { target, topicId, todoId, frequency, hour, minute, weekday, runAtIso, agentId, note, retryMode, retryTime, reenable }
  const [opened, setOpened] = useState(form)
  const dirty = modalOpen && isChanged(form, opened)
  useHoldPage(`schedule-form:${editingId || 'new'}`, dirty)
  const { confirm, confirmDiscard, dialog: confirmDialog } = useConfirm()
  const requestClose = async () => {
    if (!saving && (!dirty || await confirmDiscard())) setModalOpen(false)
  }
  const dialogRef = useRef(null)
  useBackLayer(modalOpen, LAYER.dialog, requestClose)
  useDialogFocus(dialogRef, { open: modalOpen, onEscape: requestClose, cycleTab: true })

  const todos = state?.todos || []
  const agents = state?.agents || []
  // #61: only live topics can be a target (an archived topic switches its schedules off).
  const topics = (state?.topics || []).filter(t => !t.archived)
  const ctx = { todos, topics: state?.topics || [] }
  const recentRuns = collectRecentRuns(schedules, 20, ctx)

  // Every successful write calls this again, superseding reads started before the write.
  const listSeq = useRef(0)
  const loadSchedules = useCallback(async () => {
    const seq = ++listSeq.current
    setLoading(true)
    try {
      const res = await rpc('list-schedules', {})
      if (seq !== listSeq.current) return
      setSchedules(res.schedules || [])
      setLoaded(true)
      setLoadError('')
    } catch (err) {
      if (seq === listSeq.current) setLoadError(String(err?.message || err))
    } finally {
      if (seq === listSeq.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    loadSchedules()
    return () => { listSeq.current += 1 }
  }, [loadSchedules])
  useLiveRefresh(loadSchedules)

  const openForm = (id, next, edit = null) => {
    setEditingId(id)
    setTarget(next.target)
    setTopicId(next.topicId)
    setTodoId(next.todoId)
    setFrequency(next.frequency)
    setHour(next.hour)
    setMinute(next.minute)
    setWeekday(next.weekday)
    setRunAtIso(next.runAtIso)
    setAgentId(next.agentId)
    setNote(next.note)
    setRetryMode(next.retryMode)
    setRetryTime(next.retryTime)
    setReenable(false)
    setOpened({ ...next, reenable: false })
    setTargetEdit(edit)
    setModalOpen(true)
  }

  const openCreate = () => openForm('', {
    target: 'card', topicId: topics[0]?.id || '', todoId: todos[0]?.id || '',
    frequency: 'daily', hour: 9, minute: 0, weekday: 1, runAtIso: '',
    agentId: '', note: '', retryMode: '', retryTime: '06:00',
  })

  useEffect(() => {
    if (!createRequested) return
    if (!modalOpen) openCreate()
    onCreateHandled?.()
  }, [createRequested, onCreateHandled])

  const openEdit = sch => {
    const retry = retryFormFromValue(sch.retryAfter)
    // A stored target that is not a select option starts as '' + disabled placeholder
    // (it used to be kept in state while the browser showed option 1: a fake selection that saved the dead id).
    const sel = resolveScheduleEditSelection(sch, { topics, todos })
    openForm(sch.id, {
      target: sel.target, topicId: sel.topicId, todoId: sel.todoId,
      frequency: sch.frequency || 'daily', hour: sch.hour ?? 9, minute: sch.minute ?? 0, weekday: sch.weekday ?? 1,
      runAtIso: String(sch.runAtIso || '').replace('T', ' ').slice(0, 16),
      agentId: sch.agentId || '', note: sch.note || '', retryMode: retry.mode, retryTime: retry.time,
    }, { stale: sel.stale, extra: sel.extra, previousName: sel.previousName, reenableOffer: scheduleNeedsReenableOffer(sch, ctx) })
  }

  const applyPreset = preset => {
    setFrequency(preset.frequency)
    setHour(preset.hour)
    setMinute(preset.minute)
    setWeekday(preset.weekday)
  }
  const currentPreset = activePresetId({ frequency, hour, minute, weekday })

  const handleCreate = async e => {
    e.preventDefault()
    // The chosen id must be a current option (live topic / listed card), not just non-empty.
    const targetProblem = scheduleTargetProblem({ target, topicId, todoId }, { topics, todos, extra: targetEdit?.extra })
    if (targetProblem === 'invalid') {
      notify?.(target === 'topic' ? translate('schedules.pickedTopicUnavailable') : translate('schedules.pickedCardUnavailable'), 'error')
      return
    }
    if (target === 'card' && !todoId) {
      notify?.(translate('schedules.createAndSelectACardFirst'), 'error')
      return
    }
    if (target === 'topic' && !topicId) {
      notify?.(translate('schedules.selectATopicFirst'), 'error')
      return
    }
    let retryAfter = ''
    try {
      retryAfter = retryAfterFromForm(retryMode, retryTime)
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
      return
    }
    setSaving(true)
    try {
      await rpc('save-schedule', {
        ...(editingId ? { id: editingId, ...(targetEdit?.reenableOffer && reenable ? { enabled: true } : {}) } : { enabled: true }),
        target,
        todoId: target === 'card' ? todoId : '',
        topicId: target === 'topic' ? topicId : '',
        frequency,
        hour: Number(hour),
        minute: Number(minute),
        weekday: Number(weekday),
        runAtIso: runAtIso.trim(),
        timezone: 'Asia/Shanghai',
        agentId: target === 'card' ? agentId : '',
        note: note.trim(),
        retryAfter,
      })
      notify?.(editingId ? translate('schedules.scheduleSaved') : translate('schedules.scheduleCreated'), 'success')
      setModalOpen(false)
      await loadSchedules()
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setSaving(false)
    }
  }

  const toggleEnabled = async sch => {
    try {
      await rpc('save-schedule', { id: sch.id, enabled: !sch.enabled })
      await loadSchedules()
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    }
  }

  const triggerNow = async id => {
    try {
      const res = await rpc('trigger-schedule', { id })
      notify?.(translate('schedules.scheduleTriggered', { status: res.status || 'ok' }), 'success')
      await loadSchedules()
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    }
  }

  const removeSchedule = async sch => {
    const tv = scheduleTargetView(sch, ctx)
    const ok = await confirm({
      title: translate('schedules.deleteSchedule'),
      message: translate('schedules.deleteScheduleAndStopFutureTriggers', { value: tv.state !== 'missing' ? translate('schedules.targetName', { kind: tv.kind, name: tv.name }) : translate('schedules.this') }),
      detail: tv.isTopic ? translate('schedules.theTopicAndPreviousWakeMessages') : translate('schedules.theCardAndPreviousBuildsWill'),
      confirmLabel: translate('schedules.deleteRule'),
      testId: 'confirm-delete-schedule',
    })
    if (!ok) return
    const id = sch.id
    try {
      await rpc('delete-schedule', { id })
      notify?.(translate('schedules.scheduleDeleted'), 'success')
      await loadSchedules()
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    }
  }

  // Target choices. A value that is not an option renders as the disabled
  // placeholder (value '') instead of letting the browser fake-select option 1; switching target kind blanks a dead id.
  const foldPresets = phone && editingId
  const Presets = foldPresets ? 'details' : 'div'
  const topicSel = scheduleSelectView(topicId, topics, { stale: Boolean(targetEdit?.stale?.topic), extra: targetEdit?.extra?.topic })
  const cardSel = scheduleSelectView(todoId, todos, { stale: Boolean(targetEdit?.stale?.card), extra: targetEdit?.extra?.card })
  const targetOk = target === 'topic' ? topicSel.valid : cardSel.valid
  const switchTarget = next => {
    setTarget(next)
    const ids = normalizeScheduleTargetIds({ topicId, todoId }, { topics, todos, extra: targetEdit?.extra })
    if (ids.topicId !== topicId) setTopicId(ids.topicId)
    if (ids.todoId !== todoId) setTodoId(ids.todoId)
  }

  return (
    <div className="ic-page-scroll">
      <div className={`ic-page-inner ${schedules.length === 0 ? 'ic-page-fill' : ''}`}>
        <div className="ic-between">
          <div className="ic-page-head-text">
            <h1 className="ic-page-title">{translate('nav.schedules')}</h1>
            <div className="ic-hint">{translate('schedules.buildCardsOrWakeTopicsOn')}</div>
          </div>
          <div className="ic-row">
            <button type="button" className="ic-btn" onClick={loadSchedules} disabled={loading}>
              <RefreshCw size={14} />
              {translate('agents.refresh')}
            </button>
            {schedules.length > 0 && (
              <button type="button" className="ic-btn primary" onClick={openCreate} data-testid="btn-new-schedule">
                <Plus size={14} />
                {translate('schedules.newSchedule')}
              </button>
            )}
          </div>
        </div>

        {loadError && (
          <LoadFailed title={translate('schedules.loadFailed')} error={loadError} stale={schedules.length > 0}
            busy={loading} onRetry={loadSchedules} testId="schedules-load-failed" />
        )}

        {schedules.length === 0 ? loadError ? null : !loaded ? <LoadingState testId="schedules-loading" /> : (
          <div className="ic-dashed-card ic-schedules-empty ic-empty-state" data-testid="schedules-empty">
            <NoSchedulesIllustration size={84} />
            <div className="ic-dashed-title">{translate('schedules.noSchedulesYet')}</div>
            <p className="ic-dashed-desc">{translate('schedules.runACardOrTopicHourly')}</p>
            <div className="ic-empty-actions">
              <button type="button" className="ic-btn primary" onClick={openCreate} data-testid="btn-new-schedule">
                <Plus size={14} />
                {translate('schedules.newSchedule')}
              </button>
            </div>
          </div>
        ) : (
        <>
        <div className="ic-card ic-sched-list">
          <div className="ic-sched-table-scroll" data-testid="schedule-table-scroll">
            <table className="ic-table ic-sched-table ic-sched-rules">
              <thead>
                <tr>
                  <th>{translate('schedules.target')}</th>
                  <th>{translate('schedules.frequency')}</th>
                  <th>{translate('schedules.nextRunBeijing')}</th>
                  <th>{translate('schedules.lastRun')}</th>
                  <th>{translate('common.status')}</th>
                  <th>{translate('common.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {schedules.map(s => {
                  const tv = scheduleTargetView(s, ctx)
                  const rv = scheduleResultView(s)
                  const nextRun = formatScheduleTime(s.nextRunAt)
                  const lastRun = formatScheduleTime(s.lastRunAt)
                  const retry = s.enabled && s.retryAt > 0 ? `${translate('preview.retry')} ${formatScheduleTime(s.retryAt)}` : ''
                  const policy = s.retryAfter ? retryPolicyLabel(s.retryAfter) : ''
                  const compact = phone && expandedId !== s.id
                  const last = s.recentRuns?.[0]
                  const result = compact && last ? runResultLabel(last.result) : kernelText(rv.text)
                  const freqDesc = s.frequency === 'once'
                    ? translate('schedules.once2', { runAtIso: formatScheduleRunAt(s.runAtIso) })
                    : s.frequency === 'hourly'
                      ? translate('schedules.hourly2', { value: String(s.minute).padStart(2, '0') })
                      : s.frequency === 'weekly'
                        ? translate('schedules.every', { first: weekdays()[s.weekday] || weekdays()[1], second: String(s.hour).padStart(2, '0'), third: String(s.minute).padStart(2, '0') })
                        : translate('schedules.daily2', { first: String(s.hour).padStart(2, '0'), second: String(s.minute).padStart(2, '0') })
                  return (
                    <tr key={s.id} data-testid={`schedule-row-${s.id}`} data-compact={compact || undefined}>
                      <td data-label={translate('schedules.target')}>
                        <Target className="ic-sched-target" type={phone ? 'button' : undefined}
                          aria-expanded={phone ? !compact : undefined}
                          onClick={phone ? () => setExpandedId(compact ? s.id : '') : undefined}>
                          <span className={`ic-badge ic-sched-kind ${tv.isTopic ? 'is-topic' : ''}`}>{tv.kind}</span>
                          <span className="ic-sched-target-name" title={tv.name}>{tv.name}</span>
                          {phone && <ChevronDown size={14} aria-hidden="true" />}
                        </Target>
                        {tv.topicWarning && <div className="ic-sched-warn" data-testid="schedule-card-topic-warning" title={tv.topicWarning}>{tv.topicWarning}</div>}
                        {(tv.warning || rv.disabledReason) && (
                          <div className="ic-sched-warn" data-testid="schedule-target-warning">{kernelText(rv.disabledReason) || translate('schedules.scheduleDisabledAutomatically', { warning: tv.warning })}</div>
                        )}
                        {s.note && <div className="ic-hint ic-sched-note" title={s.note}>{s.note}</div>}
                      </td>
                      <td data-label={translate('schedules.frequency')}>
                        <span className="ic-badge">{FREQ_LABELS[s.frequency] || s.frequency}</span>
                        <div className="ic-hint ic-mono" title={freqDesc}>{freqDesc}</div>
                        {compact && <span className={`ic-sched-result tone-${rv.tone}`}>{result}</span>}
                        {policy && <div className="ic-hint" title={policy}>{policy}</div>}
                      </td>
                      <td className="ic-mono" data-label={translate('schedules.nextRun')}>
                        <div title={nextRun}>{nextRun}</div>
                        {retry && <div className="ic-sched-retry" title={retry}>{retry}</div>}
                      </td>
                      <td data-label={translate('schedules.lastRun')}>
                        <div className="ic-mono" title={lastRun}>{lastRun}</div>
                        <div className={`ic-sched-result tone-${rv.tone}`} title={result}>{result}</div>
                        {rv.error && <div className="ic-sched-error" title={kernelText(rv.error)}>{rv.code && !rv.error.includes(rv.code) ? `[${rv.code}] ` : ''}{kernelText(rv.error)}</div>}
                        {rv.remedy && <div className="ic-hint ic-sched-remedy" title={kernelText(rv.remedy)}>{translate('common.suggestedAction')}{kernelText(rv.remedy)}</div>}
                      </td>
                      <td data-label={translate('common.status')}>
                        <Switch size="sm" checked={Boolean(s.enabled)} onChange={() => toggleEnabled(s)}
                          label={s.enabled ? translate('schedules.enable') : translate('schedules.disable')} />
                      </td>
                      <td className="ic-sched-actions" data-label={translate('common.actions')}>
                        <div className="ic-row" style={{ gap: '6px' }}>
                          <button type="button" className={phone ? 'ic-btn icon ghost' : 'ic-btn sm'} onClick={() => triggerNow(s.id)}
                            aria-label={translate('schedules.runNow')} title={translate('schedules.runNow')}>
                            <Play size={12} />
                            {!phone && translate('schedules.runNow')}
                          </button>
                          <button type="button" className="ic-btn icon ghost" onClick={() => openEdit(s)} title={translate('common.edit')} aria-label={translate('schedules.editSchedule')} data-testid={`btn-edit-schedule-${s.id}`}>
                            <Pencil size={13} />
                          </button>
                          <button type="button" className="ic-btn icon ghost" onClick={() => removeSchedule(s)} title={translate('common.delete')} aria-label={translate('schedules.deleteSchedule2')} data-testid={`btn-delete-schedule-${s.id}`}>
                            <Trash2 size={13} style={{ color: 'var(--ic-danger)' }} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>

          <div className="ic-card ic-sched-runs" data-testid="schedule-runs">
            <div className="ic-sched-runs-head">
              <div className="ic-section-title">{translate('schedules.recentActivity')}</div>
              <div className="ic-hint">{translate('schedules.triggersQuotaChecksAndResultsOn')} {recentRuns.length} {translate('diagnostics.entries')}</div>
            </div>
            {recentRuns.length === 0 ? (
              <div className="ic-hint">{translate('schedules.noTriggersYet')}</div>
            ) : (
              <div className="ic-sched-table-scroll">
                <table className="ic-table ic-sched-table">
                  <thead>
                    <tr>
                      <th>{translate('schedules.time')}</th>
                      <th>{translate('schedules.target')}</th>
                      <th>{translate('board.type')}</th>
                      <th>{translate('schedules.result')}</th>
                      <th>{translate('schedules.quotaBackoff')}</th>
                      <th>{translate('common.description')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recentRuns.map(r => {
                      const at = formatScheduleTime(r.at, { includeSeconds: true })
                      const target = `${r.targetKind} · ${r.targetName}`
                      const result = runResultLabel(r.result) + (r.errorCode ? ` [${r.errorCode}]` : '')
                      return (
                        <tr key={r.id}>
                          <td className="ic-mono" data-label={translate('schedules.time')} title={at}>{at}</td>
                          <td data-label={translate('schedules.target')}><div className="ic-sched-target-name" title={target}>{target}</div></td>
                          <td data-label={translate('board.type')}>{runKindLabel(r.kind)}</td>
                          <td data-label={translate('schedules.result')} title={result}>{result}</td>
                          <td data-label={translate('schedules.quotaBackoff')}>{r.quotaBackoff ? translate('schedules.yes') : translate('schedules.no')}</td>
                          <td data-label={translate('common.description')}><div className="ic-sched-detail">{scheduleDetail(r.detail) || '—'}{r.remedy ? translate('schedules.suggested', { remedy: kernelText(r.remedy) }) : ''}</div></td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
        )}
      </div>

      {modalPresence.mounted && (
        <div
          className={`ic-backdrop${modalPresence.closing ? ' is-closing' : ''}`}
          data-presence={modalPresence.closing ? 'closing' : 'open'}
          inert={modalPresence.closing ? true : undefined}
          onClick={requestClose}
        >
          <div
            ref={dialogRef}
            className={`ic-modal${modalPresence.closing ? ' is-closing' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-label={editingId ? translate('schedules.editSchedule') : translate('schedules.newSchedule')}
            data-testid="schedule-modal"
            data-presence={modalPresence.closing ? 'closing' : 'open'}
            onAnimationEnd={modalPresence.onAnimationEnd}
            onClick={e => e.stopPropagation()}
          >
            <div className="ic-modal-head">
              <div className="ic-modal-title">
                <CalendarClock size={16} />
                <span>{editingId ? translate('schedules.editSchedule2') : translate('schedules.createSchedule')}</span>
              </div>
              <button type="button" className="ic-btn icon ghost" disabled={saving} onClick={requestClose}>
                <X size={16} />
              </button>
            </div>
            <form onSubmit={handleCreate}>
              <div className="ic-modal-body">
                <div className="ic-field">
                  <label className="ic-label">{translate('schedules.scheduleTarget')}</label>
                  <div className="ic-preset-row" role="group" aria-label={translate('schedules.scheduleTarget')} data-testid="schedule-target">
                    {SCHEDULE_TARGET_OPTIONS.map(o => (
                      <button
                        key={o.id}
                        type="button"
                        className={`ic-chip-btn ${target === o.id ? 'active' : ''}`}
                        aria-pressed={target === o.id}
                        onClick={() => switchTarget(o.id)}
                        data-testid={`schedule-target-${o.id}`}
                      >
                        {target === o.id && <Check size={12} strokeWidth={2} aria-hidden="true" />}
                        {o.label}
                      </button>
                    ))}
                  </div>
                  <div className="ic-hint">
                    {target === 'topic'
                      ? translate('schedules.sendAWakeMessageAtThe')
                      : translate('schedules.startABuildForThisCard')}
                  </div>
                </div>

                {target === 'card' ? (
                  <div className="ic-field">
                    <label className="ic-label" htmlFor="schedule-todo">{translate('schedules.linkedCard')}</label>
                    <Choice id="schedule-todo" aria-label={translate('schedules.linkedCard')} required
                      data-testid="schedule-todo-select" value={cardSel.value} onChange={setTodoId}
                      placeholder={translate('schedules.createACardFirst')}
                      options={[
                        ...(cardSel.placeholder ? [{ value: '', disabled: true, label: translate('schedules.pickCardAgain') }] : []),
                        ...cardSel.options.map(t => ({ value: t.id, label: t.optionLabel || `#${t.number} ${t.title}` })),
                      ]} />
                    {targetEdit?.stale?.card && <div className="ic-sched-warn" data-testid="schedule-stale-target-hint">{translate('schedules.previousTargetGone', { name: targetEdit.previousName || '—' })}</div>}
                  </div>
                ) : (
                  <div className="ic-field">
                    <label className="ic-label" htmlFor="schedule-topic">{translate('schedules.topicToWake')}</label>
                    <Choice id="schedule-topic" aria-label={translate('schedules.topicToWake')} required
                      data-testid="schedule-topic-select" value={topicSel.value} onChange={setTopicId}
                      placeholder={translate('schedules.noUnarchivedTopics')}
                      options={[
                        ...(topicSel.placeholder ? [{ value: '', disabled: true, label: translate('schedules.pickTopicAgain') }] : []),
                        ...topicSel.options.map(t => ({ value: t.id, label: (t.optionLabel || topicDisplayTitle(t)) + (t.autopilot ? translate('schedules.auto') : '') })),
                      ]} />
                    {targetEdit?.stale?.topic && <div className="ic-sched-warn" data-testid="schedule-stale-target-hint">{translate('schedules.previousTargetGone', { name: targetEdit.previousName || '—' })}</div>}
                  </div>
                )}

                <Presets className="ic-field ic-sched-presets">
                  {foldPresets ? <summary>{translate('schedules.presetsBeijing')}</summary> : <label className="ic-label">{translate('schedules.presetsBeijing')}</label>}
                  <div className="ic-preset-row" role="group" aria-label={translate('schedules.presets')} data-testid="schedule-presets">
                    {SCHEDULE_PRESETS.map(p => (
                      <button
                        key={p.id}
                        type="button"
                        className={`ic-chip-btn ${currentPreset === p.id ? 'active' : ''}`}
                        aria-pressed={currentPreset === p.id}
                        onClick={() => applyPreset(p)}
                        data-testid={`schedule-preset-${p.id}`}
                      >
                        {currentPreset === p.id && <Check size={12} strokeWidth={2} aria-hidden="true" />}
                        {p.label}
                      </button>
                    ))}
                  </div>
                </Presets>

                <div className="ic-grid-2">
                  <div className="ic-field">
                    <label className="ic-label" htmlFor="schedule-freq">{translate('schedules.frequency2')}</label>
                    <SegmentedControl activeId="schedule-freq" aria-label={translate('schedules.frequency2')}
                      value={frequency} onChange={setFrequency} variant="tray" size="lg" fullWidth className="ic-schedule-frequency"
                      options={[
                        { value: 'hourly', label: translate('schedules.hourly') },
                        { value: 'daily', label: translate('schedules.daily') },
                        { value: 'weekly', label: translate('schedules.weekly') },
                        { value: 'once', label: translate('schedules.once') },
                      ]} />
                  </div>
                  {target === 'card' ? (
                    <div className="ic-field">
                      <label className="ic-label" htmlFor="schedule-agent">{translate('schedules.agentOverrideOptional')}</label>
                      <AgentChoice id="schedule-agent" agents={agents} auto={translate('schedules.useCardDefault')}
                        aria-label={translate('schedules.agentOverrideOptional')} value={agentId} onChange={setAgentId} />
                    </div>
                  ) : (
                    <div className="ic-field">
                      <label className="ic-label">{translate('schedules.runBy')}</label>
                      <div className="ic-hint ic-sched-static">{translate('schedules.topicLead')}</div>
                    </div>
                  )}
                </div>

                {frequency === 'once' ? (
                  <div className="ic-field">
                    <label className="ic-label">{translate('schedules.runAtBeijingYyyyMmDd')}</label>
                    <input
                      className="ic-input ic-mono"
                      value={runAtIso}
                      onChange={e => setRunAtIso(e.target.value)}
                      placeholder="2026-12-10 09:30"
                      required
                      {...imeGuardProps()}
                    />
                  </div>
                ) : (
                  <div className="ic-grid-3">
                    {frequency === 'weekly' && (
                      <div className="ic-field">
                        <label className="ic-label" htmlFor="schedule-day">{translate('schedules.day')}</label>
                        <Choice id="schedule-day" value={String(weekday)} onChange={v => setWeekday(Number(v))} searchable={false}
                          aria-label={translate('schedules.day')} options={weekdays().map((label, i) => ({ value: String(i), label }))} />
                      </div>
                    )}
                    {frequency !== 'hourly' && (
                      <div className="ic-field">
                        <label className="ic-label" htmlFor="schedule-hour">{translate('schedules.hour023')}</label>
                        <NumberField id="schedule-hour" asNumber min={0} max={23} value={hour} onChange={setHour}
                          label={translate('schedules.hour023')} />
                      </div>
                    )}
                    <div className="ic-field">
                      <label className="ic-label" htmlFor="schedule-minute">{translate('schedules.minute059')}</label>
                      <NumberField id="schedule-minute" asNumber min={0} max={59} value={minute} onChange={setMinute}
                        label={translate('schedules.minute059')} />
                    </div>
                  </div>
                )}

                <div className="ic-grid-2">
                  <div className="ic-field">
                    <label className="ic-label" htmlFor="schedule-retry">{translate('schedules.onQuotaOrRateLimit')}</label>
                    <Choice id="schedule-retry" value={retryMode} onChange={setRetryMode} data-testid="schedule-retry-mode"
                      aria-label={translate('schedules.onQuotaOrRateLimit')} options={RETRY_MODES.map(m => ({ value: m.id, label: m.label }))} />
                  </div>
                  {retryMode === 'time' && (
                    <div className="ic-field">
                      <label className="ic-label">{translate('schedules.retryTimeBeijing24Hour')}</label>
                      <input className="ic-input ic-mono" value={retryTime} onChange={e => setRetryTime(e.target.value)} placeholder="06:00" data-testid="schedule-retry-time" {...imeGuardProps()} />
                    </div>
                  )}
                </div>
                {retryMode && (
                  <div className="ic-hint">{translate('schedules.checkQuotaBeforeRetryingIfUnavailable')}</div>
                )}

                <div className="ic-field">
                  <label className="ic-label">{target === 'topic' ? translate('schedules.instructionsIncludedInWakeMessage') : translate('schedules.note')}</label>
                  <input className="ic-input" value={note} onChange={e => setNote(e.target.value)} placeholder={target === 'topic' ? translate('schedules.eGQuotaRecoveredResumeLast') : translate('schedules.eGRunRegressionTestsBefore')} {...imeGuardProps()} />
                </div>
                {editingId && targetEdit?.reenableOffer && (
                  <div className="ic-field" data-testid="schedule-reenable-field">
                    {/* One-step recovery for a rule auto-disabled because its target went away */}
                    <Checkbox checked={reenable && targetOk} disabled={!targetOk} onChange={e => setReenable(e.target.checked)}
                      data-testid="schedule-reenable" label={translate('schedules.saveAndReenable')} />
                    <div className="ic-hint">{targetOk ? translate('schedules.saveAndReenableHint') : translate('schedules.saveAndReenablePickFirst')}</div>
                  </div>
                )}
              </div>
              <div className="ic-modal-foot">
                <button type="button" className="ic-btn" disabled={saving} onClick={requestClose}>{translate('common.cancel')}</button>
                <button type="submit" className="ic-btn primary" disabled={saving || !targetOk}>{translate('schedules.saveRule')}</button>
              </div>
            </form>
          </div>
        </div>
      )}
      {confirmDialog}
    </div>
  )
}
