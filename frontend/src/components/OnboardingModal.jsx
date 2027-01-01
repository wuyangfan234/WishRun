import { Choice, EngineChoice } from './FormChoice.jsx'
import Migration from './Migration.jsx'
import { t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useRef, useState } from 'react'
import { Activity, AlertTriangle, Bot, Check, CheckCircle2, ChevronRight, Copy, Cpu, Database, FolderGit2, FolderOpen, ListChecks, PackageOpen, RefreshCw, X } from 'lucide-react'
import { AUTH_MODE_OPTIONS, copyTextSafe, rpc } from '../lib/api.js'
import { formatHarnessLabel } from '../lib/agent-avatar.js'
import { roleName } from '../lib/i18n/kernel.js'
import {
  followsLead,
  pickOnboardingHarness,
  previewRoles,
  primaryHarness,
  retargetPrimary,
  summarizeEngines,
} from '../lib/onboarding.js'
import { DEMO_AGENT_ID, seedDemoProject } from '../../../src/shared/demo-seed.mjs'

import { BrandMark } from './BrandIllustrations.jsx'
import DirectoryPickerModal from './DirectoryPickerModal.jsx'
import useHoldPage, { isChanged } from './useHoldPage.js'
import { usePresence } from '../lib/motion.js'

// Command → words (split at spaces) → segments (split after '/'). Each segment is kept whole, so a pinned package can
// only wrap after a scope slash (`@agentclientprotocol/` + `codex-acp@2.14.1`), never at its own hyphens.
const commandWords = text => String(text || '').split(' ').map(w => w.split(/(?<=\/)/))

// #71 four steps: 0 engine check → 1 first project (or the demo project) → 2 lead engine/model → 3 confirm & finish.
const STEPS = Object.freeze([0, 1, 2, 3])
const LAST_STEP = STEPS[STEPS.length - 1]
const FIRST_PROJECT = Object.freeze({ projectName: '', repoPath: '', defaultBranch: 'main', testCommand: 'npm test' })

export default function OnboardingModal({
  open,
  state,
  isAutoOnboarding = true,
  onDismiss,
  onCompleted,
  notify,
}) {
  const WORKBENCH_NAME = translate('brand.name')
  const [step, setStep] = useState(0)
  const [diag, setDiag] = useState(null)
  const [diagStatus, setDiagStatus] = useState('loading') // loading | ready | error
  const [diagError, setDiagError] = useState('')
  const [projectName, setProjectName] = useState(FIRST_PROJECT.projectName)
  const [repoPath, setRepoPath] = useState(FIRST_PROJECT.repoPath)
  const [defaultBranch, setDefaultBranch] = useState(FIRST_PROJECT.defaultBranch)
  const [testCommand, setTestCommand] = useState(FIRST_PROJECT.testCommand)
  const [firstProject, setFirstProject] = useState(null) // { id, name, demo }
  const [chiefHarness, setChiefHarness] = useState('')
  const [chiefAuthMode, setChiefAuthMode] = useState('native')
  const [chiefModel, setChiefModel] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const wasOpenRef = useRef(false)
  // The user picked an engine by hand: a later diagnostics refresh must not overwrite the choice.
  const harnessTouchedRef = useRef(false)
  // #481 The guide starts over when the page is loaded again: what was filled in is here only, on whichever step it is.
  const lead = { chiefAuthMode, chiefModel }
  const [openedLead, setOpenedLead] = useState(lead)
  useHoldPage('onboarding', open && (step > 1 || harnessTouchedRef.current || isChanged(lead, openedLead)
    || isChanged({ projectName, repoPath, defaultBranch, testCommand }, FIRST_PROJECT)), '[data-testid="onboarding-guide"]')
  const stateRef = useRef(state)
  stateRef.current = state

  const loadDiagnostics = () => {
    let cancelled = false
    setDiagStatus('loading')
    setDiagError('')
    rpc('get-diagnostics', {})
      .then(res => {
        if (cancelled) return
        setDiag(res)
        setDiagStatus('ready')
        if (!harnessTouchedRef.current) {
          // Replace the old hard-coded hermes-acp: keep the lead's engine while usable, else the most ready one.
          const picked = pickOnboardingHarness(res?.harnesses, chiefHarnessRef.current)
          if (picked) setChiefHarness(picked)
        }
      })
      .catch(err => {
        if (cancelled) return
        setDiag(null)
        setDiagStatus('error')
        setDiagError(String(err?.message || err || translate('guide.diagnosticsTemporarilyUnavailable')))
      })
    return () => { cancelled = true }
  }
  const chiefHarnessRef = useRef('')
  chiefHarnessRef.current = chiefHarness
  const cancelDiagRef = useRef(null)

  // Initialize wizard strictly on `open: false -> true`; SSE refreshes of `state` must never cancel
  // in-flight `get-diagnostics` or reset the user back to Step 0 / wipe typed repo/model values.
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      return undefined
    }
    if (wasOpenRef.current) return undefined
    wasOpenRef.current = true
    setStep(0)
    setDiag(null)
    setFirstProject(null)
    harnessTouchedRef.current = false
    const curState = stateRef.current
    const chief = (curState?.agents || []).find(a => a.id === curState?.settings?.chiefAgentId || a.role === 'chief')
    const current = (chief && primaryHarness(chief)) || curState?.settings?.defaultHarness || ''
    chiefHarnessRef.current = current
    setChiefHarness(current)
    const filled = {
      chiefAuthMode: chief?.modelConfigs?.[0]?.authMode || chief?.authMode || 'native',
      chiefModel: chief?.modelConfigs?.[0]?.model ?? chief?.model ?? '',
    }
    setChiefAuthMode(filled.chiefAuthMode)
    setChiefModel(filled.chiefModel)
    setOpenedLead(filled)
    cancelDiagRef.current = loadDiagnostics()
    return () => {
      cancelDiagRef.current?.()
      wasOpenRef.current = false
    }
  }, [open])

  const { mounted, closing, onAnimationEnd } = usePresence(open, 150, 'ic-modal-exit')

  // Bring the step that just opened into view inside the scrolling guide body (the last step opens below the fold).
  const bodyRef = useRef(null)
  useEffect(() => {
    if (!open) return
    bodyRef.current?.querySelector('.ic-guide-step.current')?.scrollIntoView?.({ block: 'nearest' })
  }, [open, step])

  // The listener stays registered while the reopened guide is open and reads the latest values from a ref: App passes a
  // new onDismiss on every render, and a re-render landing mid-dispatch would otherwise drop the Esc (#328, #329).
  const escStateRef = useRef(null)
  escStateRef.current = { busy, pickerOpen, onDismiss }
  useEffect(() => {
    if (!open || isAutoOnboarding) return undefined
    const onKey = e => {
      const latest = escStateRef.current
      if (e.key !== 'Escape' || latest.busy || latest.pickerOpen) return
      if (document.querySelector('.ic-backdrop, .ic-drawer-backdrop, .ic-lightbox-backdrop, [role="dialog"], [role="alertdialog"]')) return
      e.preventDefault()
      latest.onDismiss?.()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, isAutoOnboarding])

  if (!mounted) return null

  const recheck = () => {
    cancelDiagRef.current?.()
    cancelDiagRef.current = loadDiagnostics()
  }

  const skipWizard = async () => {
    if (!isAutoOnboarding) {
      onDismiss?.()
      return
    }
    setBusy(true)
    try {
      const res = await rpc('save-settings', { onboardingCompleted: true })
      onCompleted?.(res.state)
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const copyCommand = async text => {
    const ok = await copyTextSafe(text)
    notify?.(ok ? translate('guide.commandCopied') : translate('guide.copyFailed'), ok ? 'success' : 'error')
  }

  const handleAddFirstProject = async () => {
    if (!projectName.trim() && !repoPath.trim()) {
      setStep(2)
      return
    }
    setBusy(true)
    try {
      const name = projectName.trim() || repoPath.split('/').filter(Boolean).pop() || 'my-project'
      const res = await rpc('add-project', {
        name,
        displayName: name,
        repoPath: repoPath.trim(),
        defaultBranch: defaultBranch.trim() || 'main',
        testCommand: testCommand.trim(),
      })
      setFirstProject({ id: res?.project?.id || '', name, demo: false })
      notify?.(translate('guide.addedFirstProject', { name }), 'success')
      setStep(2)
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleUseDemo = async () => {
    setBusy(true)
    try {
      const agents = stateRef.current?.agents || []
      const name = translate('guide.demoProjectName')
      const { project } = await seedDemoProject(rpc, {
        name,
        description: translate('guide.demoProjectDescription'),
        title: translate('guide.demoCardTitle'),
        spec: translate('guide.demoCardSpec'),
        agentId: agents.some(a => a.id === DEMO_AGENT_ID) ? DEMO_AGENT_ID : '',
      })
      setFirstProject({ id: project.id, name: project.displayName || name, demo: true })
      setStep(2)
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleFinish = async () => {
    setBusy(true)
    try {
      const curState = stateRef.current
      const agents = curState?.agents || []
      const chief = agents.find(a => a.id === curState?.settings?.chiefAgentId) || agents.find(a => a.role === 'chief')
      if (chief && chiefHarness) {
        await rpc('quick-configure-chief', {
          harness: chiefHarness,
          authMode: chiefAuthMode,
          model: chiefModel.trim(),
          modelConfigs: retargetPrimary(chief, { harness: chiefHarness, authMode: chiefAuthMode, model: chiefModel }),
        })
        // The daily assistant follows the lead's engine until someone points it elsewhere.
        const follower = agents.find(a => followsLead(a, chief))
        if (follower && primaryHarness(follower) !== chiefHarness) {
          await rpc('save-agent', { id: follower.id, modelConfigs: retargetPrimary(follower, { harness: chiefHarness }) })
        }
      }
      const res = await rpc('save-settings', { onboardingCompleted: true })
      notify?.(translate('guide.isReady', { value: WORKBENCH_NAME }), 'success')
      onCompleted?.(res.state)
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const harnesses = diag?.harnesses?.length ? diag.harnesses : (state?.harnesses || [])
  const engines = summarizeEngines(harnesses)
  const diagReady = diagStatus === 'ready' && Boolean(diag)
  const enginesReady = diagReady && engines.ready
  const harnessOptions = harnesses.length > 0
    ? harnesses
    : (chiefHarness ? [{ id: chiefHarness, name: chiefHarness }] : [])
  const selectedHarnessLabel = chiefHarness ? formatHarnessLabel(chiefHarness, harnesses) : '—'
  const selectedUsable = engines.usable.some(h => h.id === chiefHarness)
  const harnessSummary = diagReady && chiefHarness && !selectedUsable
    ? translate('guide.engineNotReadySummary', { name: selectedHarnessLabel })
    : selectedHarnessLabel
  const authModeLabel = AUTH_MODE_OPTIONS.find(o => o.value === chiefAuthMode)?.label || chiefAuthMode
  const roles = previewRoles(state?.agents || [], { leadId: state?.settings?.chiefAgentId, harness: chiefHarness })
  const projectSummary = firstProject
    ? (firstProject.demo ? translate('guide.summaryDemoProject', { name: firstProject.name }) : firstProject.name)
    : translate('guide.summaryNoProject')

  const renderStepBadge = target => {
    // Moving past the engine check without a usable engine is a deferral, not a completed step.
    if (target === 0 && step > 0 && diagReady && !engines.ready) return <span className="ic-badge warn">{translate('guide.configureLaterBadge')}</span>
    if (step > target) return <span className="ic-badge success">{translate('phase.completed')}</span>
    if (step === target) return <span className="ic-badge success">{translate('guide.current')}</span>
    return <span className="ic-badge">{translate('phase.todo')}</span>
  }

  const renderStepNum = target => {
    const done = step > target && !(target === 0 && diagReady && !engines.ready)
    return (
      <span className={`ic-step-num ${step === target ? 'active' : done ? 'done' : ''}`}>
        {done ? <Check size={13} strokeWidth={2.4} /> : target + 1}
      </span>
    )
  }

  const handleStepKeyDown = (e, target) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      setStep(target)
    }
  }

  const renderStepHead = (target, title) => (
    <div
      className="ic-guide-step-head"
      role="button"
      tabIndex={0}
      aria-expanded={step === target}
      onClick={() => setStep(target)}
      onKeyDown={e => handleStepKeyDown(e, target)}
      data-testid={`guide-step-head-${target}`}
    >
      <span className="ic-row">
        {renderStepNum(target)}
        <strong>{title}</strong>
      </span>
      {renderStepBadge(target)}
    </div>
  )

  const renderCommand = (kind, text, testId) => (
    <div className="ic-harness-cmd">
      <span className="ic-harness-cmd-kind">{kind}</span>
      {/* Breaks only at spaces; a pinned package name never wraps at its own hyphen (too long → scrolls sideways). */}
      <code className="ic-mono" data-testid={testId} title={text} style={{ overflowX: 'auto' }}>
        {commandWords(text).map((segments, i) => (
          <React.Fragment key={i}>
            {i > 0 ? ' ' : ''}
            {segments.map((seg, j) => <React.Fragment key={j}>{j > 0 && <wbr />}<span className="ic-guide-cmd-seg" style={{ whiteSpace: 'nowrap' }}>{seg}</span></React.Fragment>)}
          </React.Fragment>
        ))}
      </code>
      <button
        type="button"
        className="ic-btn sm ghost"
        onClick={() => copyCommand(text)}
        title={translate('guide.copyCommand', { kind })}
        aria-label={translate('guide.copyCommand', { kind })}
      >
        <Copy size={13} />
      </button>
    </div>
  )

  const versionLabel = diagReady && diag.version
    ? `v${diag.version}`
    : diagStatus === 'error'
      ? '—'
      : translate('harnessMatrix.checking')
  const mcpLabel = diagReady && typeof diag.mcpToolsCount === 'number'
    ? String(diag.mcpToolsCount)
    : diagStatus === 'error'
      ? '—'
      : translate('harnessMatrix.checking')
  const usableLabel = diagReady
    ? translate('guide.enginesUsableCount', { usable: engines.usable.length, total: engines.total })
    : diagStatus === 'error'
      ? '—'
      : translate('harnessMatrix.checking')
  const engineCollapsedHint = diagStatus === 'error'
    ? translate('guide.diagnosticsFailedExpandForDetails')
    : !diagReady
      ? translate('guide.localRuntimeCheckPending')
      : engines.ready
        ? translate('guide.enginesReadyHint', { name: selectedHarnessLabel })
        : translate('guide.noEngineCollapsed')

  return (
    <>
      <aside
        className={`ic-guide-dock${closing ? ' is-closing' : ''}`}
        aria-label={translate('guide.firstLaunchSetup')}
        data-testid="onboarding-guide"
        data-guide-mode={isAutoOnboarding ? 'auto' : 'manual'}
        data-presence={closing ? 'closing' : 'open'}
        inert={closing ? true : undefined}
        onAnimationEnd={onAnimationEnd}
      >
        <div className="ic-guide-card" role="region" aria-label={translate('guide.quickStartGuide')}>
          <div className="ic-guide-band">
            <span className="ic-row" style={{ gap: '6px', color: 'var(--text-heading)' }}>
              <BrandMark size={16} variant="mono" />
              <span className="ic-eyebrow">{translate('guide.getStarted')}</span>
            </span>
            {/* #146 Reopened from settings: closing only hides the card, setup stays complete. */}
            <button type="button" className="ic-btn ghost sm" onClick={skipWizard} disabled={busy} data-testid="guide-skip">
              <X size={13} />
              {isAutoOnboarding ? translate('guide.skipSetup') : translate('guide.closeGuide')}
            </button>
          </div>

          <div className="ic-guide-body" ref={bodyRef} style={{ scrollPaddingBlock: 'var(--space-5)' }}>
            <div>
              <h2 className="ic-section-title" style={{ marginBottom: '4px' }}>{translate('guide.fourStepsToSetUp')}{WORKBENCH_NAME}</h2>
              <p className="ic-guide-intro">
                {translate('guide.wizardIntro')}
              </p>
            </div>

            {/* Step 0: Engine check */}
            <div className={`ic-guide-step ${step === 0 ? 'current' : ''}`} data-testid="guide-step-0">
              {renderStepHead(0, translate('guide.engineCheck'))}
              {step === 0 ? (
                <div className="ic-guide-inset">
                  <Migration first/>
                  <div className="ic-row">
                    <span className={`ic-badge ${diagReady ? 'success' : diagStatus === 'error' ? 'danger' : ''}`}>
                      <Activity size={11} />
                      {translate('guide.version')} {versionLabel}
                    </span>
                    <span className={`ic-badge ${diagReady ? 'info' : ''}`}>{translate('guide.mcpTools')} {mcpLabel}</span>
                    <span className={`ic-badge ${enginesReady ? 'success' : diagReady ? 'warn' : ''}`} data-testid="guide-engine-count">
                      <Cpu size={11} />
                      {translate('guide.engine')} {usableLabel}
                    </span>
                  </div>
                  {diagStatus === 'error' && (
                    <div className="ic-badge danger" style={{ alignSelf: 'flex-start' }}>
                      <AlertTriangle size={12} />
                      <span>{translate('guide.cannotLoadDiagnostics')}{diagError ? translate('common.detail', { detail: diagError }) : ''}</span>
                    </div>
                  )}
                  {diagReady && engines.ready && (
                    <div className="ic-hint" data-testid="guide-engine-ready">
                      <CheckCircle2 size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                      {translate('guide.enginesReadyHint', { name: selectedHarnessLabel })}
                    </div>
                  )}
                  {diagReady && !engines.ready && (
                    <div className="ic-guide-inset" data-testid="guide-engine-missing" style={{ borderTop: 'none', paddingTop: 0 }}>
                      <div className="ic-hint">
                        <AlertTriangle size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                        {translate('guide.noEngineHint')}
                      </div>
                      {engines.recommended.map(r => (
                        <div key={r.id} data-testid={`guide-recommend-${r.id}`}>
                          <strong>{formatHarnessLabel(r.id, harnesses)}</strong>
                          {r.install && renderCommand(translate('guide.install'), r.install, `guide-install-${r.id}`)}
                          {r.login && renderCommand(translate('guide.login'), r.login, `guide-login-${r.id}`)}
                        </div>
                      ))}
                      {engines.blocked.map(b => (
                        <div key={b.id} data-testid={`guide-blocked-${b.id}`}>
                          <span className="ic-hint">{translate('guide.engineNeedsLogin', { name: formatHarnessLabel(b.id, harnesses) })}</span>
                          {b.login && renderCommand(translate('guide.login'), b.login, `guide-login-${b.id}`)}
                        </div>
                      ))}
                      <div className="ic-hint">{translate('guide.afterInstallRecheck')}</div>
                    </div>
                  )}
                  <div className="ic-hint ic-mono" style={{ display: 'flex', alignItems: 'flex-start', gap: '6px' }}>
                    <Database size={12} style={{ flexShrink: 0, marginTop: '3px' }} />
                    <span className="ic-break-url" style={{ minWidth: 0 }}>
                      {translate('guide.sqlite')}{diagReady && diag.dbPath ? diag.dbPath : diagStatus === 'error' ? '—' : translate('harnessMatrix.checking')}
                    </span>
                  </div>
                  <div className="ic-row">
                    <button type="button" className="ic-btn sm" onClick={recheck} disabled={busy || diagStatus === 'loading'} data-testid="guide-recheck">
                      <RefreshCw size={13} className={diagStatus === 'loading' ? 'ic-spin' : ''} />
                      {translate('guide.recheck')}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="ic-hint">{engineCollapsedHint}</div>
              )}
            </div>

            {/* Step 1: First project (or demo) */}
            <div className={`ic-guide-step ${step === 1 ? 'current' : ''}`} data-testid="guide-step-1">
              {renderStepHead(1, translate('project.addFirst'))}
              {step === 1 ? (
                <div className="ic-guide-inset">
                  {firstProject ? (
                    <div className="ic-hint" data-testid="guide-project-done">
                      <CheckCircle2 size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                      {projectSummary}
                    </div>
                  ) : (
                    <>
                      <div className="ic-field">
                        <label className="ic-label" htmlFor="ic-guide-repo">{translate('guide.localGitRepositoryPath')}</label>
                        <div className="ic-input-row">
                          <input
                            id="ic-guide-repo"
                            className="ic-input ic-mono"
                            value={repoPath}
                            onChange={e => setRepoPath(e.target.value)}
                            placeholder="/Users/example/projects/my-app"
                          />
                          <button type="button" className="ic-btn sm" onClick={() => setPickerOpen(true)}>
                            <FolderOpen size={13} />
                            {translate('guide.directory')}
                          </button>
                        </div>
                      </div>
                      <div className="ic-grid-2">
                        <div className="ic-field">
                          <label className="ic-label" htmlFor="ic-guide-project">{translate('guide.projectName')}</label>
                          <input id="ic-guide-project" className="ic-input" value={projectName} onChange={e => setProjectName(e.target.value)} placeholder="my-app" />
                        </div>
                        <div className="ic-field">
                          <label className="ic-label" htmlFor="ic-guide-branch">{translate('guide.defaultBranch')}</label>
                          <input id="ic-guide-branch" className="ic-input ic-mono" value={defaultBranch} onChange={e => setDefaultBranch(e.target.value)} />
                        </div>
                      </div>
                      <div className="ic-field">
                        <label className="ic-label" htmlFor="ic-guide-test">{translate('guide.testCommand')}</label>
                        <input id="ic-guide-test" className="ic-input ic-mono" value={testCommand} onChange={e => setTestCommand(e.target.value)} />
                      </div>
                      <div className="ic-guide-inset">
                        <div className="ic-hint">{translate('guide.demoProjectHint')}</div>
                        <div className="ic-row">
                          <button type="button" className="ic-btn sm" onClick={handleUseDemo} disabled={busy} data-testid="guide-use-demo">
                            <PackageOpen size={13} />
                            {translate('guide.useDemoProject')}
                          </button>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              ) : (
                <div className="ic-hint">
                  <FolderGit2 size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                  {firstProject ? projectSummary : translate('guide.setTheRepositoryPathAndTest')}
                </div>
              )}
            </div>

            {/* Step 2: Lead engine */}
            <div className={`ic-guide-step ${step === 2 ? 'current' : ''}`} data-testid="guide-step-2">
              {renderStepHead(2, translate('guide.configureTheLead'))}
              {step === 2 ? (
                <div className="ic-guide-inset">
                  <div className="ic-field">
                    <label className="ic-label" htmlFor="ic-guide-harness">{translate('guide.acpEngineHarness')}</label>
                    <EngineChoice id="ic-guide-harness" data-testid="guide-harness-select"
                      aria-label={translate('guide.acpEngineHarness')} value={chiefHarness}
                      engines={harnessOptions} selectable={() => true}
                      onChange={id => {
                        harnessTouchedRef.current = true
                        setChiefHarness(id)
                      }} />
                    {diagReady && chiefHarness && !selectedUsable && (
                      <span className="ic-hint" data-testid="guide-harness-unusable">{translate('guide.selectedEngineNotReady')}</span>
                    )}
                  </div>
                  <div className="ic-field">
                    <label className="ic-label" htmlFor="ic-guide-auth">{translate('guide.authenticationAuthmode')}</label>
                    <Choice id="ic-guide-auth" aria-label={translate('guide.authenticationAuthmode')}
                      value={chiefAuthMode} onChange={setChiefAuthMode} options={AUTH_MODE_OPTIONS} />
                  </div>
                  <div className="ic-field">
                    <label className="ic-label" htmlFor="ic-guide-model">{translate('guide.modelIdOptional')}</label>
                    <input id="ic-guide-model" className="ic-input ic-mono" value={chiefModel} onChange={e => setChiefModel(e.target.value)} placeholder={translate('guide.leaveBlankForEngineDefault')} />
                  </div>
                </div>
              ) : (
                <div className="ic-hint">
                  <Bot size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                  {step > 2 ? harnessSummary : translate('guide.chooseTheLeadsAcpEngineAnd')}
                </div>
              )}
            </div>

            {/* Step 3: Confirm */}
            <div className={`ic-guide-step ${step === 3 ? 'current' : ''}`} data-testid="guide-step-3">
              {renderStepHead(3, translate('guide.confirmAndFinish'))}
              {step === 3 ? (
                <div className="ic-guide-inset" data-testid="guide-summary">
                  <dl className="ic-guide-inset" style={{ margin: 0, borderTop: 'none', paddingTop: 0 }}>
                    <div>
                      <dt className="ic-label">{translate('guide.engine')}</dt>
                      <dd className="ic-hint" style={{ margin: 0 }} data-testid="guide-summary-engine">
                        {harnessSummary}
                      </dd>
                    </div>
                    <div>
                      <dt className="ic-label">{translate('guide.summaryModel')}</dt>
                      <dd className="ic-hint ic-mono" style={{ margin: 0 }} data-testid="guide-summary-model">
                        {translate('guide.modelSummary', { model: chiefModel.trim() || translate('guide.leaveBlankForEngineDefault'), auth: authModeLabel })}
                      </dd>
                    </div>
                    <div>
                      <dt className="ic-label">{translate('guide.summaryProject')}</dt>
                      <dd className="ic-hint" style={{ margin: 0 }} data-testid="guide-summary-project">{projectSummary}</dd>
                    </div>
                    <div>
                      <dt className="ic-label">{translate('guide.summaryRoles')}</dt>
                      <dd style={{ margin: 0 }}>
                        <ul className="ic-guide-inset" style={{ margin: 0, padding: 0, listStyle: 'none', borderTop: 'none', gap: '4px' }} data-testid="guide-summary-roles">
                          {roles.map(r => (
                            <li key={r.agent.id} className="ic-hint" data-agent-id={r.agent.id} style={{ display: 'flex', alignItems: 'baseline', gap: '8px', minWidth: 0 }}>
                              <strong style={{ flexShrink: 0, color: 'var(--text-primary)' }}>{r.agent.name}</strong>
                              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{translate('guide.roleSummary', { role: roleName(r.agent) || r.agent.role, engine: formatHarnessLabel(r.harness, harnesses) })}</span>
                            </li>
                          ))}
                        </ul>
                      </dd>
                    </div>
                  </dl>
                  {firstProject?.demo && <div className="ic-hint">{translate('guide.demoRemoveHint')}</div>}
                </div>
              ) : (
                <div className="ic-hint">
                  <ListChecks size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                  {translate('guide.confirmHint')}
                </div>
              )}
            </div>
          </div>

          <div className="ic-guide-foot">
            {step > 0 ? (
              <button type="button" className="ic-btn sm" onClick={() => setStep(s => s - 1)} disabled={busy}>
                {translate('guide.back')}
              </button>
            ) : (
              <span className="ic-hint">{translate('guide.step')} {step + 1} / {STEPS.length}</span>
            )}

            {step === 0 && (
              <button type="button" className="ic-btn primary sm" onClick={() => setStep(1)} data-testid="guide-next-0">
                {enginesReady || diagStatus !== 'ready' ? translate('guide.nextAddProject') : translate('guide.configureLater')}
                <ChevronRight size={14} />
              </button>
            )}
            {step === 1 && (
              <button
                type="button"
                className="ic-btn primary sm"
                onClick={firstProject ? () => setStep(2) : handleAddFirstProject}
                disabled={busy}
                data-testid="guide-next-1"
              >
                {firstProject ? translate('guide.next') : (repoPath.trim() || projectName.trim() ? translate('guide.createAndContinue') : translate('guide.addLater'))}
                <ChevronRight size={14} />
              </button>
            )}
            {step === 2 && (
              <button type="button" className="ic-btn primary sm" onClick={() => setStep(3)} disabled={busy} data-testid="guide-next-2">
                {translate('guide.next')}
                <ChevronRight size={14} />
              </button>
            )}
            {step === LAST_STEP && (
              <button type="button" className="ic-btn primary sm" onClick={handleFinish} disabled={busy} data-testid="guide-finish">
                <CheckCircle2 size={14} />
                {busy ? translate('guide.finishing') : translate('guide.openWorkbench')}
              </button>
            )}
          </div>
        </div>
      </aside>

      <DirectoryPickerModal
        open={open && pickerOpen}
        title={translate('guide.chooseTheFirstProjectRepository')}
        initialPath={repoPath}
        onSelect={p => {
          setRepoPath(p)
          if (!projectName.trim()) {
            const base = p.split('/').filter(Boolean).pop() || ''
            if (base) setProjectName(base)
          }
        }}
        onClose={() => setPickerOpen(false)}
      />
    </>
  )
}
