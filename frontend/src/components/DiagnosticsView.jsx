import { doctorText, kernelText } from '../lib/i18n/kernel.js'
import { localeTag, t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useId, useMemo, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  Database,
  HeartPulse,
  MessageSquareText,
  RefreshCw,
  Search,
  ShieldAlert,
} from 'lucide-react'
import { formatShanghaiTime, rpc } from '../lib/api.js'
import { imeGuardProps } from '../lib/ime.js'
import { DEFAULT_PAGE_SIZE, flattenTeamSkills, normalizePageSize, paginate, splitDoctorChecks } from '../lib/kb-governance.js'
import {
  PULSE_ROWS,
  defaultDiagnosticsDetailOpen,
  formatPulseDuration,
  hasAnyDiagnosticsDetailOpen,
  summarizeDiagnosticsDetails,
  toggleAllDiagnosticsDetails,
} from '../lib/diagnostics-view.js'
import { harnessAdapterLabel } from '../lib/harness-matrix.js'
import KbPager from './KbPager.jsx'

function DiagDisclosure({
  icon: Icon,
  title,
  summary,
  badge,
  open,
  onToggle,
  testId,
  toggleTestId,
  children,
}) {
  const panelId = useId()
  return (
    <section className={`ic-diag-disclosure${open ? ' is-open' : ''}`} data-testid={testId}>
      <button
        type="button"
        className="ic-diag-disclosure-head"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={onToggle}
        data-testid={toggleTestId}
      >
        <span className="ic-diag-disclosure-left">
          <ChevronRight size={15} className="ic-diag-disclosure-chevron" aria-hidden="true" />
          {Icon && <Icon size={15} className="ic-diag-icon" aria-hidden="true" />}
          <span className="ic-diag-disclosure-title">{title}</span>
        </span>
        <span className="ic-diag-disclosure-right">
          {badge}
          {summary && <span className="ic-diag-disclosure-summary">{summary}</span>}
        </span>
      </button>
      {open && (
        <div id={panelId} className="ic-diag-disclosure-body">
          {children}
        </div>
      )}
    </section>
  )
}

const EXIT_REASONS = {
  stopped: () => translate('diagnostics.exitStopped'),
  incomplete: () => translate('diagnostics.exitIncomplete'),
  uncaughtException: () => translate('diagnostics.exitUncaughtException'),
  killed: () => translate('diagnostics.exitKilled'),
  unrecorded: () => translate('diagnostics.exitUnrecorded'),
}

// #360 How the previous kernel run ended, and what held this one's event loop. Read by its own RPC, so it shows up
// without waiting for the environment check.
function RuntimePulsePanel({ pulse, loading }) {
  const [showAll, setShowAll] = useState(false)
  const exit = pulse?.lastExit
  const events = pulse?.events || []
  const time = ms => formatShanghaiTime(ms, { includeSeconds: true })
  const hint = pulse && (
    <span className="ic-hint" data-testid="diag-pulse-hint">
      {translate('diagnostics.pulseHint', { uptime: formatPulseDuration(pulse.uptimeMs), seconds: (pulse.warnMs ?? 0) / 1000 })}
    </span>
  )
  const facts = exit && [
    exit.at
      ? translate(exit.reason === 'incomplete' ? 'diagnostics.exitBeganAt' : 'diagnostics.exitAt', { time: time(exit.at) })
      : translate('diagnostics.exitTimeUnknown', { time: time(exit.lastWriteAt) }),
    exit.signal && translate('diagnostics.exitSignal', { signal: exit.signal }),
    !exit.clean && exit.exitCode != null && translate('diagnostics.exitCode', { code: exit.exitCode }),
  ].filter(Boolean)

  return (
    <div className="ic-diag-panel" data-testid="diag-runtime-pulse">
      <div className="ic-card-head">
        <div className="ic-diag-panel-title">
          <HeartPulse size={15} className="ic-diag-icon" aria-hidden="true" />
          <span>{translate('diagnostics.pulseTitle')}</span>
        </div>
        {exit && (
          <span className={`ic-badge ${exit.clean ? 'success' : 'warn'}`} data-testid="diag-last-exit-status">
            {exit.clean ? translate('diagnostics.lastExitClean') : translate('diagnostics.lastExitAbnormal')}
          </span>
        )}
      </div>
      {!pulse ? (
        <div className="ic-inline-empty">{loading ? translate('diagnostics.loadingStatus') : '—'}</div>
      ) : (
        <>
          <div className="ic-diag-check-item" data-testid="diag-last-exit">
            <span className="ic-row">
              {exit && (exit.clean
                ? <CheckCircle2 size={15} className="ic-diag-status-pass" aria-hidden="true" />
                : <AlertTriangle size={15} className="ic-diag-status-warn" aria-hidden="true" />)}
              <strong>{exit ? (EXIT_REASONS[exit.reason] || EXIT_REASONS.unrecorded)() : translate('diagnostics.exitNone')}</strong>
            </span>
            {exit && <div className="ic-diag-check-summary">{facts.join(' · ')}</div>}
            {exit?.fault && (
              <div className="ic-hint ic-diag-check-fix" data-testid="diag-last-exit-fault">
                {exit.reason !== 'uncaughtException' && `${translate('diagnostics.exitLastFault', { time: time(exit.fault.at) })} `}
                <span className="ic-mono">{exit.fault.name}: {exit.fault.message}</span>
              </div>
            )}
          </div>
          {events.length === 0 ? (
            <div className="ic-inline-empty">
              <span><strong data-testid="diag-stalls-empty">{translate('diagnostics.noStalls')}</strong> {hint}</span>
            </div>
          ) : (
            <div className="ic-diag-stack-sm">
              {hint}
              <ul className="ic-diag-stalls" data-testid="diag-stalls">
                {(showAll ? events : events.slice(0, PULSE_ROWS)).map(event => (
                  <li key={`${event.startedAt}-${event.suspectedSleep}`}>
                    <span>{time(event.startedAt)}</span>
                    <strong>{formatPulseDuration(event.durationMs)}</strong>
                    <span className={`ic-badge ${event.suspectedSleep ? '' : 'warn'}`}>
                      {event.suspectedSleep ? translate('diagnostics.suspectedSleep') : translate('diagnostics.kernelStall')}
                    </span>
                  </li>
                ))}
              </ul>
              {events.length > PULSE_ROWS && (
                <button
                  type="button"
                  className="ic-btn sm ghost ic-diag-doctor-toggle"
                  onClick={() => setShowAll(v => !v)}
                  aria-expanded={showAll}
                  data-testid="diag-stalls-toggle"
                >
                  {showAll ? translate('diagnostics.showFewerStalls') : translate('diagnostics.showAllStalls', { count: events.length })}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}

// #78: the quota half (providers, refresh, pause gate, token usage) moved to QuotaView.jsx (primary nav 额度与用量).
// This view keeps the runtime diagnostics only and is embedded in Settings -> Advanced & Diagnostics.
export default function DiagnosticsView({ notify, embedded = false }) {
  const [diag, setDiag] = useState(null)
  const [pulse, setPulse] = useState(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [detailOpen, setDetailOpen] = useState(defaultDiagnosticsDetailOpen)

  const loadAll = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      await Promise.all([
        rpc('get-diagnostics', {}).then(setDiag),
        rpc('get-runtime-pulse', {}).then(setPulse),
      ])
    } catch (err) {
      const msg = String(err?.message || err)
      setLoadError(msg)
      notify?.(msg, 'error')
    } finally {
      setLoading(false)
    }
  }, [notify])

  useEffect(() => {
    loadAll()
  }, [loadAll])

  const doctorChecks = Array.isArray(diag?.doctor?.checks) ? diag.doctor.checks : []
  // #62: the doctor report is one summary line; only warn/fail items are always shown, passes fold away.
  const doctor = splitDoctorChecks(doctorChecks)
  const [doctorOpen, setDoctorOpen] = useState(false)
  // #62: the skill ledger is one flat, searchable, paged table instead of one full table per project.
  const [skillQuery, setSkillQuery] = useState('')
  const [skillPage, setSkillPage] = useState(1)
  const [skillPageSize, setSkillPageSize] = useState(DEFAULT_PAGE_SIZE)
  const skillLedger = useMemo(() => flattenTeamSkills(diag?.teamSkills, skillQuery), [localeTag(), diag?.teamSkills, skillQuery])
  const skillPaged = paginate(skillLedger.rows, skillPage, skillPageSize)
  useEffect(() => { setSkillPage(1) }, [skillQuery])
  const maint = diag?.load?.maintenance || null
  const memGov = maint?.memoryGovernance || null
  const memGovHasIssues = Boolean(
    memGov && !memGov.error && (
      Number(memGov.duplicateGroups || 0) > 0
      || Number(memGov.staleCandidates || 0) > 0
      || Number(memGov.invalidScopes || 0) > 0
    ),
  )

  const detailSummary = useMemo(() => summarizeDiagnosticsDetails(diag, skillLedger), [diag, skillLedger])
  const anyDetailOpen = hasAnyDiagnosticsDetailOpen(detailOpen)
  const toggleDetail = key => setDetailOpen(prev => ({ ...prev, [key]: !prev[key] }))
  const toggleAllDetails = () => setDetailOpen(toggleAllDiagnosticsDetails(!anyDetailOpen))

  const runtimeSummaryText = detailSummary.ready
    ? translate('diagnostics.runtimeSummary', {
        tables: detailSummary.tables,
        harnesses: detailSummary.harnesses,
        topics: detailSummary.activeTopics,
      })
    : '—'
  const skillsSummaryText = detailSummary.ready
    ? (detailSummary.skillErrors > 0
        ? translate('diagnostics.skillsSummaryWithErrors', { count: detailSummary.skillsTotal, errors: detailSummary.skillErrors })
        : translate('diagnostics.skillsSummary', { count: detailSummary.skillsTotal }))
    : '—'
  const wakesSummaryText = !detailSummary.ready
    ? '—'
    : detailSummary.wakesCount > 0
      ? translate('diagnostics.wakesSummary', { count: detailSummary.wakesCount })
      : translate('diagnostics.wakesEmptySummary')
  const repliesSummaryText = !detailSummary.ready
    ? '—'
    : detailSummary.repliesSampled > 0
      ? translate('diagnostics.last', { count: detailSummary.repliesSampled })
      : translate('diagnostics.repliesEmptySummary')

  const body = (
    <div className={embedded ? 'ic-embedded-diag' : 'ic-page-inner ic-diag-standalone'} data-testid="diagnostics-view">
      <div className="ic-diag-head">
        <div className="ic-diag-head-titles">
          {embedded ? (
            <>
              <h2 className="ic-set-section-title">{translate('diagnostics.systemDiagnostics')}</h2>
              <p className="ic-set-section-desc">{translate('diagnostics.engineChecksDoctorSqliteMcpSkills')}</p>
            </>
          ) : (
            <>
              <div className="ic-eyebrow">RUNTIME TELEMETRY</div>
              <h1 className="ic-page-title">{translate('diagnostics.systemDiagnostics')}</h1>
              <div className="ic-hint">
                {translate('diagnostics.engineChecksDoctorSqliteMcpSkills')}
              </div>
            </>
          )}
        </div>
        <div className="ic-diag-head-actions">
          <button
            type="button"
            className="ic-btn sm"
            onClick={loadAll}
            disabled={loading}
            aria-busy={loading}
            data-testid="diag-refresh-btn"
          >
            <RefreshCw size={13} className={loading ? 'ic-spin' : ''} aria-hidden="true" />
            <span>{translate('diagnostics.refreshDiagnostics')}</span>
          </button>
        </div>
      </div>

      {loading && !diag && (
        <div className="ic-diag-state-banner" role="status" data-testid="diag-loading">
          <RefreshCw size={14} className="ic-spin" aria-hidden="true" />
          <span>{translate('diagnostics.loadingStatus')}</span>
        </div>
      )}

      {loadError && (
        <div className="ic-diag-state-banner is-error" role="alert" data-testid="diag-error">
          <AlertTriangle size={14} aria-hidden="true" />
          <span className="ic-diag-state-text">{translate('diagnostics.loadFailed', { error: loadError })}</span>
          <button type="button" className="ic-btn sm ghost" onClick={loadAll} disabled={loading}>
            {translate('diagnostics.retryLoad')}
          </button>
        </div>
      )}

      {/* Overview KPI Grid (compact across desktop & mobile) */}
      <div className="ic-diag-kpi-grid" data-testid="diag-kpi-grid">
        <div className={embedded ? 'ic-stat-box ic-diag-kpi' : 'ic-stat-box ic-diag-kpi highlight'}>
          <span className="ic-stat-label">{translate('diagnostics.workbenchVersion')}</span>
          <span className="ic-stat-value ic-mono">v{diag?.version || '—'}</span>
          <span className="ic-hint">{diag?.brand || 'WishRun'}</span>
        </div>
        <div className="ic-stat-box ic-diag-kpi">
          <span className="ic-stat-label">{translate('diagnostics.nativeMcpTools')}</span>
          <span className="ic-stat-value">{diag ? (diag.mcpToolsCount ?? 0) : '—'}</span>
          <span className="ic-hint">{translate('diagnostics.service')}{diag?.mcpServerName || 'infinite-code'}</span>
        </div>
        <div className="ic-stat-box ic-diag-kpi ic-diag-kpi-wide">
          <span className="ic-stat-label">{translate('diagnostics.registeredHarnesses')}</span>
          <span className="ic-stat-value">{diag ? (diag.harnesses?.length ?? 0) : '—'}</span>
          <span className="ic-hint">{translate('diagnostics.activeBuilds')} {diag ? (diag.activeBuilds ?? 0) : '—'} {translate('diagnostics.reviews')} {diag ? (diag.activeReviews ?? 0) : '—'}</span>
        </div>
      </div>

      {/* Primary health signals: always visible above the fold without digging through logs */}
      <div className="ic-diag-health-stack" data-testid="diag-health-stack">
        {/* Doctor checks */}
        <div className="ic-diag-panel" data-testid="diag-doctor-card">
          <div className="ic-card-head">
            <div className="ic-diag-panel-title">
              <Activity size={15} className="ic-diag-icon" aria-hidden="true" />
              <span>{translate('diagnostics.environmentCheckDoctor')}</span>
            </div>
            {diag?.doctor && (
              <span className={`ic-badge ${diag.doctor.ok ? 'success' : 'warn'}`}>
                {diag.doctor.ok ? translate('diagnostics.allPassed') : translate('diagnostics.warningsOrFailures')}
              </span>
            )}
          </div>
          {doctorChecks.length === 0 ? (
            <div className="ic-inline-empty">
              {translate('diagnostics.theDoctorProbeIsUnavailableOr')} <code className="ic-mono">npm run doctor</code> {translate('diagnostics.inATerminalForFullDiagnostics')}
            </div>
          ) : (
            <div className="ic-diag-stack-sm" data-testid="doctor-checks">
              <div className="ic-diag-doctor-summary" data-testid="doctor-summary">
                <span className="ic-diag-doctor-count">{doctor.passCount}/{doctor.total} {translate('common.passed')}</span>
                {!doctorOpen && doctor.passed.map(chk => (
                  <span key={chk.id} className="ic-diag-doctor-chip" title={doctorText(chk.summary)}>
                    <CheckCircle2 size={12} aria-hidden="true" />
                    {kernelText(chk.title) || chk.id}
                  </span>
                ))}
                <button
                  type="button"
                  className="ic-btn sm ghost ic-diag-doctor-toggle"
                  onClick={() => setDoctorOpen(v => !v)}
                  aria-expanded={doctorOpen}
                  data-testid="doctor-toggle"
                >
                  {doctorOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  {doctorOpen ? translate('diagnostics.hideDetails') : translate('diagnostics.showDetails')}
                </button>
              </div>
              {(doctorOpen ? doctorChecks : doctor.attention).map(chk => (
                <div key={chk.id} className="ic-diag-check-item">
                  <div className="ic-between">
                    <span className="ic-row">
                      {chk.status === 'pass' ? (
                        <CheckCircle2 size={15} className="ic-diag-status-pass" aria-hidden="true" />
                      ) : chk.status === 'warn' ? (
                        <AlertTriangle size={15} className="ic-diag-status-warn" aria-hidden="true" />
                      ) : (
                        <ShieldAlert size={15} className="ic-diag-status-fail" aria-hidden="true" />
                      )}
                      <strong>{kernelText(chk.title) || chk.id}</strong>
                    </span>
                    <span className={`ic-badge ${chk.status === 'pass' ? 'success' : chk.status === 'warn' ? 'warn' : 'danger'}`}>
                      {chk.status}
                    </span>
                  </div>
                  {/* Long data-dir paths have no break points; let them wrap instead of widening the page on phones. */}
                  <div className="ic-diag-check-summary">{doctorText(chk.summary)}</div>
                  {chk.fix && <div className="ic-hint ic-mono ic-diag-check-fix">{translate('diagnostics.suggestedFix')}{doctorText(chk.fix)}</div>}
                </div>
              ))}
            </div>
          )}
        </div>

        <RuntimePulsePanel pulse={pulse} loading={loading} />

        {/* #142: Lightweight daily memory governance report (read-only counts from maintenance.daily) */}
        <div className="ic-diag-panel" data-testid="memory-governance-stats">
          <div className="ic-card-head">
            <div className="ic-diag-panel-title">
              <Database size={15} className="ic-diag-icon" aria-hidden="true" />
              <span>{translate('diagnostics.memoryGovernanceDaily')}</span>
            </div>
            {memGov && (
              <span
                className={`ic-badge ${memGov.error || memGovHasIssues ? 'warn' : 'success'}`}
                data-testid="memory-gov-status"
              >
                {memGov.error
                  ? translate('diagnostics.memoryGovernanceError')
                  : memGovHasIssues
                    ? translate('diagnostics.memoryGovernanceAttention')
                    : translate('diagnostics.memoryGovernanceHealthy')}
              </span>
            )}
          </div>
          {!memGov ? (
            <div className="ic-inline-empty">{translate('diagnostics.noMemoryGovernanceReportYet')}</div>
          ) : memGov.error ? (
            <div className="ic-hint">{translate('diagnostics.memoryGovernanceErrorDetail', { error: memGov.error })}</div>
          ) : (
            <div className="ic-diag-stack-sm">
              <div className="ic-diag-badge-grid">
                {Number(maint?.at || 0) > 0 && (
                  <span className="ic-badge" data-testid="memory-gov-last-run">
                    {translate('diagnostics.memoryGovernanceLastRun', { time: formatShanghaiTime(maint.at) })}
                  </span>
                )}
                <span className="ic-badge" data-testid="memory-gov-totals">
                  {translate('diagnostics.memoryGovernanceTotals', {
                    approved: memGov.approved ?? 0,
                    total: memGov.total ?? 0,
                  })}
                </span>
                <span className={`ic-badge ${(memGov.duplicateGroups || 0) > 0 ? 'warn' : ''}`} data-testid="memory-gov-duplicates">
                  {translate('diagnostics.memoryGovernanceDuplicates', {
                    groups: memGov.duplicateGroups ?? 0,
                    entries: memGov.duplicateEntries ?? 0,
                  })}
                </span>
                <span className={`ic-badge ${(memGov.staleCandidates || 0) > 0 ? 'warn' : ''}`} data-testid="memory-gov-stale">
                  {translate('diagnostics.memoryGovernanceStale', {
                    count: memGov.staleCandidates ?? 0,
                    days: memGov.staleDays ?? 90,
                  })}
                </span>
                <span className={`ic-badge ${(memGov.invalidScopes || 0) > 0 ? 'warn' : ''}`} data-testid="memory-gov-invalid-scopes">
                  {translate('diagnostics.memoryGovernanceInvalidScopes', {
                    count: memGov.invalidScopes ?? 0,
                  })}
                </span>
              </div>
              <div className="ic-hint">{translate('diagnostics.memoryGovernanceReadOnlyHint')}</div>
            </div>
          )}
        </div>
      </div>

      {/* Collapsible runtime details & logs: collapsed by default with live count summaries */}
      <div className="ic-diag-details" data-testid="diag-details-group">
        <div className="ic-diag-details-head">
          <h3 className="ic-diag-details-title">{translate('diagnostics.detailsHeading')}</h3>
          <button
            type="button"
            className="ic-btn ghost sm"
            onClick={toggleAllDetails}
            data-testid="diag-toggle-all-details"
          >
            {anyDetailOpen ? translate('diagnostics.collapseAllDetails') : translate('diagnostics.expandAllDetails')}
          </button>
        </div>

        {/* 1. Runtime storage & Connected ACP engines */}
        <DiagDisclosure
          icon={Database}
          title={translate('diagnostics.runtimeAndEnginesTitle')}
          summary={runtimeSummaryText}
          open={detailOpen.runtime}
          onToggle={() => toggleDetail('runtime')}
          testId="diag-group-runtime"
          toggleTestId="diag-toggle-runtime"
        >
          <div className="ic-diag-runtime-stack">
            <div className="ic-diag-subblock">
              <div className="ic-diag-subblock-title">
                <Database size={14} className="ic-diag-icon" aria-hidden="true" />
                <span>{translate('diagnostics.runtimeStorage')}</span>
              </div>
              <div className="ic-field">
                <span className="ic-label">{translate('diagnostics.sqliteDatabasePath')}</span>
                <code className="ic-code-pre ic-diag-db-path">{diag?.dbPath || '—'}</code>
              </div>
              <div className="ic-diag-badge-grid">
                <span className="ic-badge">{translate('diagnostics.tables')}{diag?.tables?.length || 0} {translate('diagnostics.total')}</span>
                <span className="ic-badge">{translate('diagnostics.activeTopics')}{diag?.activeTopicRuns ?? 0}</span>
                {diag?.bridgePort && <span className="ic-badge ic-mono">MCP Bridge :{diag.bridgePort}</span>}
              </div>
            </div>

            <div className="ic-diag-subblock">
              <div className="ic-diag-subblock-title">
                <Cpu size={14} className="ic-diag-icon" aria-hidden="true" />
                <span>{translate('diagnostics.connectedAcpEnginesHarnesses')}</span>
              </div>
              {!diag?.harnesses?.length ? (
                <div className="ic-inline-empty">{translate('diagnostics.noExternalHarnessesRegisteredMountHarnesses')}</div>
              ) : (
                <div className="ic-diag-harness-grid" data-testid="diag-harness-list">
                  {diag.harnesses.map(h => {
                    const adapterLabel = harnessAdapterLabel(h)
                    return (
                      <div key={h.id} className="ic-diag-harness-item" data-testid={`diag-harness-item-${h.id}`}>
                        <div className="ic-diag-harness-ident">
                          <strong className="ic-mono">{h.id}</strong>
                          <span className="ic-hint">{h.name}</span>
                        </div>
                        <div className="ic-diag-harness-meta">
                          {adapterLabel && (
                            <span
                              className="ic-badge ic-mono ic-diag-harness-adapter"
                              data-testid={`diag-harness-adapter-${h.id}`}
                            >
                              {adapterLabel}
                            </span>
                          )}
                          <span className="ic-badge ic-mono ic-diag-harness-engine">engine: {h.engine}</span>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        </DiagDisclosure>

        {/* 2. Team Skills Ledger (.agents/skills) */}
        <DiagDisclosure
          icon={BookOpen}
          title={translate('diagnostics.teamSkillsAgentsSkills')}
          summary={skillsSummaryText}
          badge={detailSummary.skillErrors > 0 ? <span className="ic-badge warn">{translate('diagnostics.readFailed')}</span> : null}
          open={detailOpen.skills}
          onToggle={() => toggleDetail('skills')}
          testId="diag-group-skills"
          toggleTestId="diag-toggle-skills"
        >
          {!diag?.teamSkills?.length ? (
            <div className="ic-inline-empty">
              {translate('diagnostics.noProjectHasALocalRepository')} <code className="ic-md-inline-code">.agents/skills/&lt;name&gt;/SKILL.md</code> {translate('diagnostics.onTheDefaultBranchForAutomatic')}
            </div>
          ) : (
            <div className="ic-diag-stack-md" data-testid="skill-ledger">
              <div className="ic-diag-skill-toolbar">
                {skillLedger.total > 0 && (
                  <label className="ic-kb-search ic-diag-skill-search">
                    <Search size={14} aria-hidden="true" />
                    <input
                      type="search"
                      value={skillQuery}
                      onChange={e => setSkillQuery(e.target.value)}
                      placeholder={translate('diagnostics.searchSkillNamesDescriptionsOrProjects')}
                      aria-label={translate('diagnostics.searchTeamSkills')}
                      data-testid="skill-ledger-search"
                      {...imeGuardProps()}
                    />
                  </label>
                )}
                <span className="ic-badge">
                  {translate('diagnostics.total2')} {skillLedger.total} {translate('diagnostics.skills')}
                </span>
              </div>
              {skillLedger.notes.length > 0 && (
                <div className="ic-diag-skill-notes">
                  {skillLedger.notes.map(n => (
                    <span key={n.projectId} className={`ic-badge ${n.error ? 'warn' : ''}`} title={kernelText(n.error) || translate('diagnostics.noAgentsSkillsSkillMdOn')}>
                      {n.projectName} · {n.error ? translate('diagnostics.readFailed') : translate('diagnostics.noSkills')}
                    </span>
                  ))}
                </div>
              )}
              {skillLedger.total > 0 && (skillPaged.total === 0 ? (
                <div className="ic-inline-empty">{translate('diagnostics.noMatchingSkills')}</div>
              ) : (
                <>
                  <div className="ic-diag-table-wrap">
                    <table className="ic-table ic-diag-table" data-testid="skill-ledger-table">
                      <thead>
                        <tr>
                          <th>{translate('diagnostics.skill')}</th>
                          <th>{translate('common.description')}</th>
                          <th>{translate('common.project')}</th>
                          <th>{translate('diagnostics.sourceCardCommit')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {skillPaged.items.map(({ key, projectName, branch, skill: sk }) => (
                          <tr key={key}>
                            <td className="ic-mono ic-diag-nowrap">{sk.name}</td>
                            <td>{sk.description || '—'}</td>
                            <td className="ic-diag-nowrap" title={branch}>{projectName}</td>
                            <td className="ic-mono ic-diag-nowrap">
                              {sk.sourceCard ? `#${sk.sourceCard}` : '—'}
                              {sk.sourceCommit ? ` (${sk.sourceCommit.slice(0, 8)})` : ''}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <KbPager
                    paged={skillPaged}
                    onPage={setSkillPage}
                    onPageSize={n => { setSkillPageSize(normalizePageSize(n)); setSkillPage(1) }}
                    label={translate('diagnostics.items')}
                    testId="skill-ledger-pager"
                  />
                </>
              ))}
            </div>
          )}
        </DiagDisclosure>

        {/* 3. Wake Log */}
        <DiagDisclosure
          icon={Clock}
          title={translate('diagnostics.recentWakeLog')}
          summary={wakesSummaryText}
          open={detailOpen.wakes}
          onToggle={() => toggleDetail('wakes')}
          testId="diag-group-wakes"
          toggleTestId="diag-toggle-wakes"
        >
          {!diag?.recentWakes?.length ? (
            <div className="ic-inline-empty">{translate('diagnostics.noAutomaticWakesYet')}</div>
          ) : (
            <div className="ic-diag-table-wrap">
              <table className="ic-table ic-diag-table" data-testid="diag-wakes-table">
                <thead>
                  <tr>
                    <th>{translate('diagnostics.trigger')}</th>
                    <th>{translate('diagnostics.summary')}</th>
                    <th>{translate('diagnostics.timeBeijing')}</th>
                  </tr>
                </thead>
                <tbody>
                  {diag.recentWakes.slice(0, 10).map(w => (
                    <tr key={w.id}>
                      <td className="ic-mono ic-diag-nowrap">{w.trigger}</td>
                      <td>{kernelText(w.summary)}</td>
                      <td className="ic-mono ic-diag-nowrap">{formatShanghaiTime(w.createdAt, { includeSeconds: true })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </DiagDisclosure>

        {/* 4. Chief reply length vs. the configured ceiling (soft limit) */}
        <DiagDisclosure
          icon={MessageSquareText}
          title={translate('diagnostics.leadReplyLength')}
          summary={repliesSummaryText}
          badge={detailSummary.ready && detailSummary.repliesSampled > 0 ? (
            <span className={`ic-badge ${detailSummary.repliesOverLimit > 0 ? 'warn' : 'success'}`} data-testid="chief-reply-summary-badge">
              {translate('diagnostics.overLimit')} {detailSummary.repliesOverLimit} {translate('diagnostics.times')}
            </span>
          ) : null}
          open={detailOpen.replies}
          onToggle={() => toggleDetail('replies')}
          testId="chief-reply-stats"
          toggleTestId="diag-toggle-replies"
        >
          {!diag?.chiefReplies?.sampled ? (
            <div className="ic-inline-empty">{translate('diagnostics.noLeadRepliesYet')}</div>
          ) : (
            <div className="ic-diag-stack-sm">
              <div className="ic-diag-badge-grid">
                <span className="ic-badge">{translate('diagnostics.limit')}{diag.chiefReplies.threshold} {translate('chat.chars')}</span>
                <span className="ic-badge">{translate('diagnostics.last', { count: diag.chiefReplies.sampled })}</span>
                <span className={`ic-badge ${diag.chiefReplies.overLengthCount ? 'warn' : 'success'}`} data-testid="chief-reply-over-count">
                  {translate('diagnostics.overLimit')} {diag.chiefReplies.overLengthCount} {translate('diagnostics.times')}
                </span>
                <span className="ic-badge">{translate('diagnostics.documentReferences', { count: diag.chiefReplies.withDocRefs })}</span>
                <span className="ic-badge">{translate('diagnostics.longest')} {diag.chiefReplies.maxChars} {translate('chat.chars')}</span>
                <span className="ic-badge">{translate('diagnostics.average')} {diag.chiefReplies.avgChars} {translate('chat.chars')}</span>
              </div>
              <div className="ic-diag-table-wrap">
                <table className="ic-table ic-diag-table" data-testid="diag-replies-table">
                  <thead>
                    <tr>
                      <th>{translate('diagnostics.timeBeijing')}</th>
                      <th>{translate('diagnostics.characters')}</th>
                      <th>{translate('common.status')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {diag.chiefReplies.recent.slice(0, 10).map(r => (
                      <tr key={r.id}>
                        <td className="ic-mono ic-diag-nowrap">{formatShanghaiTime(r.createdAt, { includeSeconds: true })}</td>
                        <td className="ic-mono ic-diag-nowrap">{r.proseChars ?? r.charCount}</td>
                        <td>
                          <span className="ic-diag-reply-status">
                            {r.overLength
                              ? <span className="ic-badge warn">{translate('diagnostics.overLimitMax')} {r.replyLimit}{translate('punctuation.close')}</span>
                              : <span className="ic-badge success">{translate('diagnostics.withinLimit')}</span>}
                            {r.docRefs > 0 && <span className="ic-badge">{translate('diagnostics.documents')} {r.docRefs}</span>}
                            {!r.measured && <span className="ic-hint">{translate('diagnostics.olderEntriesCountBodyText')}</span>}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </DiagDisclosure>
      </div>
    </div>
  )

  if (embedded) return body
  return <div className="ic-page-scroll">{body}</div>
}
