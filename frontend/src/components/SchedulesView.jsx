import { weekdays } from '../lib/usage-labels.js'
import { kernelText, scheduleDetail } from '../lib/i18n/kernel.js'
import { t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useState } from 'react'
import { CalendarClock, Check, Pencil, Play, Plus, RefreshCw, Trash2, X } from 'lucide-react'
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
import { useConfirm } from './ConfirmDialog.jsx'
import { usePresence } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import { topicDisplayTitle } from '../lib/topic-locator.js'

const FREQ_LABELS = {
  get hourly() { return translate('schedules.hourly') },
  get daily() { return translate('schedules.daily') },
  get weekly() { return translate('schedules.weekly') },
  get once() { return translate('schedules.once') },
}


export default function SchedulesView({ state, notify }) {
  const [schedules, setSchedules] = useState([])
  const [loading, setLoading] = useState(false)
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
  useBackLayer(modalOpen, LAYER.dialog, () => { if (!saving) setModalOpen(false) })
  // Edit-session target facts: stale (original target archived / gone → placeholder),
  // extra (live target outside the loaded page), previousName, reenableOffer; plus the "save and re-enable" tick.
  const [targetEdit, setTargetEdit] = useState(null)
  const [reenable, setReenable] = useState(false)
  const { confirm, dialog: confirmDialog } = useConfirm()

  const todos = state?.todos || []
  const agents = state?.agents || []
  // #61: only live topics can be a target (an archived topic switches its schedules off).
  const topics = (state?.topics || []).filter(t => !t.archived)
  const ctx = { todos, topics: state?.topics || [] }
  const recentRuns = collectRecentRuns(schedules, 20, ctx)

  const loadSchedules = useCallback(async () => {
    setLoading(true)
    try {
      const res = await rpc('list-schedules', {})
      setSchedules(res.schedules || [])
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setLoading(false)
    }
  }, [notify])

  useEffect(() => {
    loadSchedules()
  }, [loadSchedules])

  useEffect(() => {
    if (!modalOpen) return undefined
    const onKey = e => { if (e.key === 'Escape' && !e.defaultPrevented) setModalOpen(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [modalOpen])

  const openCreate = () => {
    setEditingId('')
    setTarget('card')
    setTopicId(topics[0]?.id || '')
    setRetryMode('')
    setRetryTime('06:00')
    setTodoId(todos[0]?.id || '')
    setFrequency('daily')
    setHour(9)
    setMinute(0)
    setWeekday(1)
    setRunAtIso('')
    setAgentId('')
    setNote('')
    setTargetEdit(null)
    setReenable(false)
    setModalOpen(true)
  }

  const openEdit = sch => {
    const retry = retryFormFromValue(sch.retryAfter)
    setEditingId(sch.id)
    // A stored target that is not a select option starts as '' + disabled placeholder
    // (it used to be kept in state while the browser showed option 1: a fake selection that saved the dead id).
    const sel = resolveScheduleEditSelection(sch, { topics, todos })
    setTarget(sel.target)
    setTopicId(sel.topicId)
    setTodoId(sel.todoId)
    setTargetEdit({ stale: sel.stale, extra: sel.extra, previousName: sel.previousName, reenableOffer: scheduleNeedsReenableOffer(sch, ctx) })
    setReenable(false)
    setRetryMode(retry.mode)
    setRetryTime(retry.time)
    setFrequency(sch.frequency || 'daily')
    setHour(sch.hour ?? 9)
    setMinute(sch.minute ?? 0)
    setWeekday(sch.weekday ?? 1)
    setRunAtIso(String(sch.runAtIso || '').replace('T', ' ').slice(0, 16))
    setAgentId(sch.agentId || '')
    setNote(sch.note || '')
    setModalOpen(true)
  }

  useEffect(() => {
    if (!modalOpen) return undefined
    const onKey = e => {
      if (e.key !== 'Escape' || saving) return
      e.preventDefault()
      setModalOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [modalOpen, saving])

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

  // Target <select> views. A value that is not an option renders as the disabled
  // placeholder (value '') instead of letting the browser fake-select option 1; switching target kind blanks a dead id.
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
            <div className="ic-eyebrow">AUTONOMOUS CADENCE</div>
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

        {schedules.length === 0 ? (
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
        <div className="ic-card">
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
                  const result = kernelText(rv.text)
                  const freqDesc = s.frequency === 'once'
                    ? translate('schedules.once2', { runAtIso: formatScheduleRunAt(s.runAtIso) })
                    : s.frequency === 'hourly'
                      ? translate('schedules.hourly2', { value: String(s.minute).padStart(2, '0') })
                      : s.frequency === 'weekly'
                        ? translate('schedules.every', { first: weekdays()[s.weekday] || weekdays()[1], second: String(s.hour).padStart(2, '0'), third: String(s.minute).padStart(2, '0') })
                        : translate('schedules.daily2', { first: String(s.hour).padStart(2, '0'), second: String(s.minute).padStart(2, '0') })
                  return (
                    <tr key={s.id} data-testid={`schedule-row-${s.id}`}>
                      <td data-label={translate('schedules.target')}>
                        <div className="ic-sched-target">
                          <span className={`ic-badge ic-sched-kind ${tv.isTopic ? 'is-topic' : ''}`}>{tv.kind}</span>
                          <span className="ic-sched-target-name" title={tv.name}>{tv.name}</span>
                        </div>
                        {tv.topicWarning && <div className="ic-sched-warn" data-testid="schedule-card-topic-warning" title={tv.topicWarning}>{tv.topicWarning}</div>}
                        {(tv.warning || rv.disabledReason) && (
                          <div className="ic-sched-warn" data-testid="schedule-target-warning">{kernelText(rv.disabledReason) || translate('schedules.scheduleDisabledAutomatically', { warning: tv.warning })}</div>
                        )}
                        {s.note && <div className="ic-hint ic-sched-note" title={s.note}>{s.note}</div>}
                      </td>
                      <td data-label={translate('schedules.frequency')}>
                        <span className="ic-badge">{FREQ_LABELS[s.frequency] || s.frequency}</span>
                        <div className="ic-hint ic-mono" title={freqDesc}>{freqDesc}</div>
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
                        <label className="ic-switch">
                          <input type="checkbox" checked={Boolean(s.enabled)} onChange={() => toggleEnabled(s)} />
                          {s.enabled ? translate('schedules.enable') : translate('schedules.disable')}
                        </label>
                      </td>
                      <td className="ic-sched-actions" data-label={translate('common.actions')}>
                        <div className="ic-row" style={{ gap: '6px' }}>
                          <button type="button" className="ic-btn sm" onClick={() => triggerNow(s.id)}>
                            <Play size={12} />
                            {translate('schedules.runNow')}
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
          onClick={() => !saving && setModalOpen(false)}
        >
          <div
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
              <button type="button" className="ic-btn icon ghost" onClick={() => setModalOpen(false)}>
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
                    <label className="ic-label">{translate('schedules.linkedCard')}</label>
                    {/* A stale card binds '' + a disabled placeholder, so picking any card fires onChange. */}
                    <select className="ic-select" value={cardSel.value} onChange={e => setTodoId(e.target.value)} required data-testid="schedule-todo-select">
                      {cardSel.placeholder && <option value="" disabled data-testid="schedule-todo-placeholder">{translate('schedules.pickCardAgain')}</option>}
                      {cardSel.options.length === 0 && !cardSel.placeholder && <option value="">{translate('schedules.createACardFirst')}</option>}
                      {cardSel.options.map(t => (
                        <option key={t.id} value={t.id}>{t.optionLabel || `#${t.number} ${t.title}`}</option>
                      ))}
                    </select>
                    {targetEdit?.stale?.card && <div className="ic-sched-warn" data-testid="schedule-stale-target-hint">{translate('schedules.previousTargetGone', { name: targetEdit.previousName || '—' })}</div>}
                  </div>
                ) : (
                  <div className="ic-field">
                    <label className="ic-label">{translate('schedules.topicToWake')}</label>
                    {/* An archived / deleted topic binds '' + a disabled placeholder, so picking any topic fires onChange. */}
                    <select className="ic-select" value={topicSel.value} onChange={e => setTopicId(e.target.value)} required data-testid="schedule-topic-select">
                      {topicSel.placeholder && <option value="" disabled data-testid="schedule-topic-placeholder">{translate('schedules.pickTopicAgain')}</option>}
                      {topicSel.options.length === 0 && !topicSel.placeholder && <option value="">{translate('schedules.noUnarchivedTopics')}</option>}
                      {topicSel.options.map(t => (
                        <option key={t.id} value={t.id}>{t.optionLabel || topicDisplayTitle(t)}{t.autopilot ? translate('schedules.auto') : ''}</option>
                      ))}
                    </select>
                    {targetEdit?.stale?.topic && <div className="ic-sched-warn" data-testid="schedule-stale-target-hint">{translate('schedules.previousTargetGone', { name: targetEdit.previousName || '—' })}</div>}
                  </div>
                )}

                <div className="ic-field">
                  <label className="ic-label">{translate('schedules.presetsBeijing')}</label>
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
                </div>

                <div className="ic-grid-2">
                  <div className="ic-field">
                    <label className="ic-label">{translate('schedules.frequency2')}</label>
                    <select className="ic-select" value={frequency} onChange={e => setFrequency(e.target.value)}>
                      <option value="hourly">{translate('schedules.hourly')}</option>
                      <option value="daily">{translate('schedules.daily')}</option>
                      <option value="weekly">{translate('schedules.weekly')}</option>
                      <option value="once">{translate('schedules.once')}</option>
                    </select>
                  </div>
                  {target === 'card' ? (
                    <div className="ic-field">
                      <label className="ic-label">{translate('schedules.agentOverrideOptional')}</label>
                      <select className="ic-select" value={agentId} onChange={e => setAgentId(e.target.value)}>
                        <option value="">{translate('schedules.useCardDefault')}</option>
                        {agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                      </select>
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
                        <label className="ic-label">{translate('schedules.day')}</label>
                        <select className="ic-select" value={weekday} onChange={e => setWeekday(e.target.value)}>
                          {weekdays().map((w, i) => <option key={i} value={i}>{w}</option>)}
                        </select>
                      </div>
                    )}
                    {frequency !== 'hourly' && (
                      <div className="ic-field">
                        <label className="ic-label">{translate('schedules.hour023')}</label>
                        <input type="number" min={0} max={23} className="ic-input" value={hour} onChange={e => setHour(e.target.value)} />
                      </div>
                    )}
                    <div className="ic-field">
                      <label className="ic-label">{translate('schedules.minute059')}</label>
                      <input type="number" min={0} max={59} className="ic-input" value={minute} onChange={e => setMinute(e.target.value)} />
                    </div>
                  </div>
                )}

                <div className="ic-grid-2">
                  <div className="ic-field">
                    <label className="ic-label">{translate('schedules.onQuotaOrRateLimit')}</label>
                    <select className="ic-select" value={retryMode} onChange={e => setRetryMode(e.target.value)} data-testid="schedule-retry-mode">
                      {RETRY_MODES.map(m => <option key={m.id || 'none'} value={m.id}>{m.label}</option>)}
                    </select>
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
                    <label className="ic-switch">
                      <input type="checkbox" checked={reenable && targetOk} disabled={!targetOk} onChange={e => setReenable(e.target.checked)} data-testid="schedule-reenable" />
                      {translate('schedules.saveAndReenable')}
                    </label>
                    <div className="ic-hint">{targetOk ? translate('schedules.saveAndReenableHint') : translate('schedules.saveAndReenablePickFirst')}</div>
                  </div>
                )}
              </div>
              <div className="ic-modal-foot">
                <button type="button" className="ic-btn" onClick={() => setModalOpen(false)}>{translate('common.cancel')}</button>
                <button type="submit" className="ic-btn primary" disabled={saving || (target === 'card' ? cardSel.options.length === 0 : topicSel.options.length === 0)}>{translate('schedules.saveRule')}</button>
              </div>
            </form>
          </div>
        </div>
      )}
      {confirmDialog}
    </div>
  )
}
