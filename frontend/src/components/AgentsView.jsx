import { roleName } from '../lib/i18n/kernel.js'
import { localeTag, t as translate, tZh } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Shield,
  SlidersHorizontal,
  Snowflake,
  Trash2,
} from 'lucide-react'
import { OrbitAgentsIcon, OrbitSparkIcon } from './Icons.jsx'
import { ChiefCrownEmblem } from './BrandIllustrations.jsx'
import { NoAgentsIllustration } from './BrandIllustrations.jsx'
import {
  copyText,
  formatContextWindowLabel,
  formatModelDisplayName,
  formatShanghaiTime,
  randomLocalId,
  refreshMissingEfforts,
  resolveModelContextWindow,
  rpc,
} from '../lib/api.js'
import { imeGuardProps } from '../lib/ime.js'
import {
  defaultRoleLabel,
  ROLE_LABELS,
  ROLE_PRESETS,
  formatAuthModeLabel,
  formatCooldownDuration,
  formatEffortLabel,
  formatHarnessLabel,
  formatSandboxLabel,
  generateRandomAvatarSeed,
  roleSelectValue,
} from '../lib/agent-avatar.js'
import { AgentAvatar, AvatarPicker } from './AgentAvatar.jsx'
import { effortOptionsForModel } from '../lib/model-picker.js'
import ModelCombobox from './ModelCombobox.jsx'
import useBackLayer from './useBackLayer.js'
import { agentStatus } from '../lib/agent-status.js'
import { LAYER } from '../lib/phone-nav.js'
import { defaultAgentHarness, harnessState, splitHarnessesByInstall, statusMeta } from '../lib/harness-matrix.js'

function filterModelsForHarness(models = [], harnessId = '') {
  const target = String(harnessId || '').trim()
  if (!target) return Array.isArray(models) ? models : []
  const base = target.replace(/-(?:acp|cli)$/, '')
  const out = []
  const seen = new Set()
  for (const m of Array.isArray(models) ? models : []) {
    if (!m) continue
    const mid = typeof m === 'string' ? m : (m.id || m.model || '')
    if (!mid || seen.has(mid)) continue
    if (typeof m === 'object') {
      const mh = String(m.harness || '').trim()
      const me = String(m.engine || '').trim()
      if ((mh || me) && mh !== target && me !== target && me !== base) continue
    }
    seen.add(mid)
    out.push(m)
  }
  return out
}

const CLEAN_AUTH_OPTIONS = Object.freeze([
  { value: 'native', get label() { return translate('agents.localLoginRecommended') } },
  { value: 'custom', get label() { return translate('agents.customEndpoint') } },
  { value: 'isolated', get label() { return translate('agents.isolatedEnvironmentLegacy') } },
])

const CLEAN_SANDBOX_OPTIONS = Object.freeze([
  { value: 'workspace-write', get label() { return translate('agents.workspaceWrite') } },
  { value: 'read-only', get label() { return translate('agents.readOnlyReview') } },
  { value: 'full-access', get label() { return translate('agents.fullAccess') } },
])

const CLEAN_APPROVAL_OPTIONS = Object.freeze([
  { value: 'on-request', get label() { return translate('agents.askAsNeeded') } },
  { value: 'never', get label() { return translate('agents.autoApprove') } },
  { value: 'untrusted', get label() { return translate('agents.askForHighRiskActionsOnly') } },
])

function defaultConfigEntry(harness = 'hermes-acp', sandbox = 'workspace-write') {
  return {
    id: randomLocalId('cfg'),
    label: '',
    harness,
    authMode: 'native',
    profile: '',
    provider: '',
    model: '',
    effort: '',
    sandbox,
    baseUrl: '',
    customModel: false,
  }
}

function buildDraftFromAgent(agent, defaultHarness) {
  if (!agent) {
    return {
      id: '',
      name: '',
      role: 'builder',
      roleLabel: '',
      avatar: generateRandomAvatarSeed('builder'),
      description: '',
      approvalPolicy: 'on-request',
      systemPrompt: '',
      autoFallback: true,
      crossFamilyReview: true,
      modelCooldownMinutes: 60,
      quotaCooldownMinutes: 360,
      quotaCooldownDays: 0.25,
      quotaDaysEdited: false,
      configs: [defaultConfigEntry(defaultHarness)],
    }
  }
  const quotaMins = Number(agent.quotaCooldownMinutes ?? 360)
  const list = Array.isArray(agent.modelConfigs) && agent.modelConfigs.length > 0
    ? agent.modelConfigs.map(c => ({ ...c }))
    : [{
        id: 'cfg-primary',
        label: tZh('agents.primaryRoute'),
        harness: agent.harness || defaultHarness,
        authMode: agent.authMode || 'native',
        profile: agent.profile || '',
        provider: agent.provider || '',
        model: agent.model || '',
        effort: agent.effort || '',
        sandbox: agent.sandbox || 'workspace-write',
        baseUrl: agent.baseUrl || '',
        customModel: Boolean(agent.customModel),
      }]
  return {
    id: agent.id || '',
    name: agent.name || '',
    role: agent.role || 'builder',
    roleLabel: agent.roleLabel || '',
    avatar: agent.avatar || '',
    description: agent.description || '',
    approvalPolicy: agent.approvalPolicy || 'on-request',
    systemPrompt: agent.systemPrompt || '',
    autoFallback: agent.autoFallback !== false,
    crossFamilyReview: agent.crossFamilyReview !== false,
    modelCooldownMinutes: Number(agent.modelCooldownMinutes ?? 60),
    quotaCooldownMinutes: quotaMins,
    quotaCooldownDays: Number((quotaMins / 1440).toFixed(2)),
    quotaDaysEdited: false,
    configs: list,
  }
}

/** Phones: running / engine fault / cooling / idle at the end of an Agent's card. */
function AgentStatus({ agent, state }) {
  const { kind, count, engine } = agentStatus(agent, state)
  const text = kind === 'running' ? translate('mobile.agentRunning', { count })
    : kind === 'fault' ? statusMeta(engine).label
      : translate(kind === 'cooling' ? 'agents.coolingDown' : 'mobile.agentIdle')
  return <span className={`ic-agent-status is-${kind}`} data-testid={`agent-status-${agent.id}`}>{text}</span>
}

export default function AgentsView({ state, phone = false, catalogRevision = 0, onStateUpdated, onDirtyChange, notify }) {
  const [catalog, setCatalog] = useState({ harnesses: [], models: [], modelWindows: {} })
  const [refreshingHarness, setRefreshingHarness] = useState('')
  const [selectedId, setSelectedId] = useState('')
  const [creating, setCreating] = useState(false)
  const [viewMode, setViewMode] = useState('overview') // 'overview' | 'detail'
  const [confirmLeaveDirty, setConfirmLeaveDirty] = useState(false)
  const [draft, setDraft] = useState(null)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [copiedId, setCopiedId] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [expandedAdvanced, setExpandedAdvanced] = useState({})
  const copiedTimerRef = useRef(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      onDirtyChange?.(false)
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
    }
  }, [onDirtyChange])

  useEffect(() => {
    onDirtyChange?.(dirty)
  }, [dirty, onDirtyChange])

  useEffect(() => {
    let alive = true
    rpc('get-model-catalog', {})
      .then(res => {
        if (!alive) return
        setCatalog({
          harnesses: res.harnesses || [],
          models: res.models || [],
          modelWindows: res.modelWindows || {},
        })
      })
      .catch(() => {})
    return () => { alive = false }
  }, [catalogRevision])

  const handleRefreshModels = async harnessId => {
    const target = String(harnessId || '').trim()
    if (!target || refreshingHarness) return
    setRefreshingHarness(target)
    try {
      const res = await rpc('refresh-harnesses', { harness: target, force: true })
      if (res?.state) onStateUpdated?.(res.state)
      const full = await rpc('get-model-catalog', {})
      setCatalog({
        harnesses: full.harnesses || res.harnesses || [],
        models: full.models || [],
        modelWindows: full.modelWindows || {},
      })
      const count = filterModelsForHarness(full.models || [], target).length
      notify?.(translate('agents.foundModels', { first: formatHarnessLabel(target, full.harnesses || harnessOptions), count }), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setRefreshingHarness('')
    }
  }

  const agents = useMemo(() => state?.agents || [], [state?.agents])
  const chiefAgentId = state?.settings?.chiefAgentId || ''
  const harnessOptions = useMemo(() => {
    const src = (state?.harnesses?.length ? state.harnesses : catalog.harnesses) || []
    if (src.length > 0) {
      const { installed, missing } = splitHarnessesByInstall(src)
      return [...installed, ...missing]
    }
    return [
      { id: 'hermes-acp', name: 'Hermes' },
      { id: 'codex-acp', name: 'Codex' },
      { id: 'claude-acp', name: 'Claude Code' },
    ]
  }, [localeTag(), catalog.harnesses, state?.harnesses])
  const defaultHarness = defaultAgentHarness(harnessOptions, state?.settings?.defaultHarness)
  const mergedModelWindows = useMemo(
    () => ({ ...(state?.modelWindows || {}), ...(catalog.modelWindows || {}) }),
    [state?.modelWindows, catalog.modelWindows],
  )

  // Keep selected agent draft synchronized when state updates
  useEffect(() => {
    if (creating) return
    if (agents.length === 0) {
      setSelectedId('')
      setDraft(null)
      setDirty(false)
      setConfirmLeaveDirty(false)
      setConfirmDeleteId('')
      setCopiedId(false)
      setExpandedAdvanced({})
      setViewMode('overview')
      return
    }
    const current = agents.find(a => a.id === selectedId)
    if (!current) {
      if (selectedId) {
        setSelectedId('')
        setDraft(null)
        setDirty(false)
        setConfirmLeaveDirty(false)
        setConfirmDeleteId('')
        setCopiedId(false)
        setExpandedAdvanced({})
        setViewMode('overview')
      }
    } else if (!dirty) {
      setDraft(buildDraftFromAgent(current, defaultHarness))
    }
  }, [agents, selectedId, creating, dirty, defaultHarness])

  const { chiefAgent, teamMembers } = useMemo(() => {
    const chief = agents.find(a => a.id === chiefAgentId) || agents.find(a => a.role === 'chief') || null
    const rest = chief ? agents.filter(a => a.id !== chief.id) : agents
    return { chiefAgent: chief, teamMembers: rest }
  }, [agents, chiefAgentId])

  const selectedAgent = useMemo(
    () => (creating ? null : (agents.find(a => a.id === selectedId) || null)),
    [agents, selectedId, creating],
  )

  const now = Date.now()

  const returnToOverview = useCallback((force = false) => {
    if (!force && dirty) {
      setConfirmLeaveDirty(true)
      return
    }
    setConfirmLeaveDirty(false)
    setCreating(false)
    setSelectedId('')
    setDraft(null)
    setDirty(false)
    setConfirmDeleteId('')
    setCopiedId(false)
    setExpandedAdvanced({})
    setViewMode('overview')
  }, [dirty])
  useBackLayer(viewMode === 'detail', LAYER.detail, () => returnToOverview(false))

  useEffect(() => {
    if (viewMode !== 'detail') return undefined
    const onKey = e => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      const tag = e.target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="listbox"]')) return
      e.preventDefault()
      returnToOverview(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [viewMode, returnToOverview])

  const selectAgent = ag => {
    setCreating(false)
    setSelectedId(ag.id)
    setDraft(buildDraftFromAgent(ag, defaultHarness))
    setDirty(false)
    setConfirmLeaveDirty(false)
    setConfirmDeleteId('')
    setCopiedId(false)
    setExpandedAdvanced({})
    setViewMode('detail')
  }

  const startCreate = () => {
    setCreating(true)
    setSelectedId('')
    setDraft(buildDraftFromAgent(null, defaultHarness))
    setDirty(true)
    setConfirmLeaveDirty(false)
    setConfirmDeleteId('')
    setCopiedId(false)
    setExpandedAdvanced({})
    setViewMode('detail')
  }

  const patchDraft = patch => {
    setDraft(prev => (prev ? { ...prev, ...patch } : prev))
    setDirty(true)
  }

  const updateConfig = (idx, patch) => {
    setDraft(prev => {
      if (!prev) return prev
      const nextConfigs = prev.configs.map((c, i) => (i === idx ? { ...c, ...patch } : c))
      return { ...prev, configs: nextConfigs }
    })
    setDirty(true)
  }

  const moveConfig = (idx, delta) => {
    setDraft(prev => {
      if (!prev) return prev
      const nextIdx = idx + delta
      if (nextIdx < 0 || nextIdx >= prev.configs.length) return prev
      const copy = [...prev.configs]
      const [item] = copy.splice(idx, 1)
      copy.splice(nextIdx, 0, item)
      return { ...prev, configs: copy }
    })
    setDirty(true)
  }

  const removeConfig = idx => {
    setDraft(prev => {
      if (!prev || prev.configs.length <= 1) return prev
      return { ...prev, configs: prev.configs.filter((_, i) => i !== idx) }
    })
    setDirty(true)
  }

  const addConfig = () => {
    setDraft(prev => {
      if (!prev || prev.configs.length >= 8) return prev
      const primarySandbox = prev.configs[0]?.sandbox || (prev.role === 'reviewer' ? 'read-only' : 'workspace-write')
      return {
        ...prev,
        configs: [...prev.configs, defaultConfigEntry(defaultHarness, primarySandbox)],
      }
    })
    setDirty(true)
  }

  const handleApplyPreset = preset => {
    const isBuiltinChief = Boolean(selectedAgent?.isBuiltin && selectedAgent?.role === 'chief')
    setDraft(prev => {
      if (!prev) return prev
      const nextConfigs = prev.configs.map((c, idx) => (idx === 0 ? { ...c, sandbox: preset.sandbox } : c))
      return {
        ...prev,
        role: isBuiltinChief ? 'chief' : preset.role,
        roleLabel: preset.label,
        configs: nextConfigs,
      }
    })
    setDirty(true)
  }

  const handleCopyId = async () => {
    if (!selectedAgent?.id) return
    const ok = await copyText(selectedAgent.id)
    if (!mountedRef.current) return
    if (ok) {
      setCopiedId(true)
      notify?.(translate('agents.agentIdCopied', { id: selectedAgent.id }), 'success')
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedId(false)
      }, 1800)
    } else {
      notify?.(translate('agents.copyFailedCopyTheIdManually'), 'error')
    }
  }

  const handleReset = () => {
    if (creating) {
      returnToOverview(true)
      return
    }
    if (selectedAgent) {
      setDraft(buildDraftFromAgent(selectedAgent, defaultHarness))
      setDirty(false)
      setConfirmLeaveDirty(false)
    }
  }

  const handleSave = async e => {
    e?.preventDefault?.()
    if (!draft) return
    if (!draft.name.trim()) {
      notify?.(translate('agents.enterAnAgentName'), 'error')
      return
    }
    setSaving(true)
    try {
      const primary = draft.configs[0] || defaultConfigEntry(defaultHarness)
      const computedQuotaMins = draft.quotaDaysEdited
        ? Math.max(0, Math.round(Number(draft.quotaCooldownDays || 0) * 1440))
        : Number(draft.quotaCooldownMinutes ?? 360)
      const res = await rpc('save-agent', {
        ...(!creating && selectedAgent?.id ? { id: selectedAgent.id } : {}),
        name: draft.name.trim(),
        role: draft.role,
        roleLabel: draft.roleLabel.trim() || defaultRoleLabel(draft.role),
        avatar: String(draft.avatar || '').trim(),
        description: draft.description.trim(),
        harness: primary.harness,
        authMode: primary.authMode,
        profile: primary.profile || '',
        provider: primary.provider || '',
        model: primary.model || '',
        effort: primary.effort || '',
        sandbox: primary.sandbox || 'workspace-write',
        approvalPolicy: draft.approvalPolicy,
        baseUrl: primary.baseUrl || '',
        customModel: Boolean(primary.customModel),
        systemPrompt: draft.systemPrompt,
        modelConfigs: draft.configs,
        autoFallback: Boolean(draft.autoFallback),
        // #310 Only reviewers use the cross-family switch; other roles keep the default (on).
        crossFamilyReview: draft.role === 'reviewer' ? draft.crossFamilyReview !== false : true,
        modelCooldownMinutes: Math.max(0, Number(draft.modelCooldownMinutes) || 0),
        quotaCooldownMinutes: computedQuotaMins,
      })
      if (res?.state) onStateUpdated?.(res.state)
      const savedAgent = res?.agent || null
      if (savedAgent?.id) {
        setCreating(false)
        setSelectedId(savedAgent.id)
        setDraft(buildDraftFromAgent(savedAgent, defaultHarness))
      }
      setDirty(false)
      setConfirmLeaveDirty(false)
      notify?.(translate('agents.savedAgent', { name: savedAgent?.name || draft.name.trim() }), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleConfirmDelete = async () => {
    if (!selectedAgent?.id) return
    setDeleting(true)
    try {
      const targetName = selectedAgent.name
      const res = await rpc('delete-agent', { id: selectedAgent.id })
      setConfirmDeleteId('')
      setDirty(false)
      setConfirmLeaveDirty(false)
      setSelectedId('')
      setDraft(null)
      setViewMode('overview')
      if (res?.state) onStateUpdated?.(res.state)
      notify?.(translate('agents.deletedAgent', { targetName }), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setDeleting(false)
    }
  }

  const handleClearCooldowns = async (agentId, configId = '') => {
    try {
      const res = await rpc('clear-agent-cooldowns', { agentId, configId })
      if (res?.state) onStateUpdated?.(res.state)
      notify?.(translate('agents.routeCooldownCleared'), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    }
  }

  const activeCooldowns = useMemo(() => {
    if (!selectedAgent) return []
    return (selectedAgent.cooldowns || []).filter(c => Number(c.untilMs || 0) > now)
  }, [selectedAgent, now])

  const primaryCfg = draft?.configs?.[0] || null
  const draftRoleLabel = roleName(draft) || ''
  const primaryWindow = primaryCfg?.model
    ? resolveModelContextWindow(mergedModelWindows, primaryCfg.model, catalog.models)
    : null
  const isSelectedChief = Boolean(!creating && chiefAgent && selectedAgent?.id === chiefAgent.id)
  const isBuiltinChief = Boolean(!creating && selectedAgent?.isBuiltin && selectedAgent?.role === 'chief')
  const canDelete = Boolean(!creating && selectedAgent && !isBuiltinChief)

  const renderChiefAvatarFrame = (avatarNode, frameTestId, crownTestId) => {
    const crownLabel = translate('agents.chiefCrownLabel')
    return (
      <span className="ic-chief-avatar-frame" data-testid={frameTestId}>
        <span className="ic-chief-avatar-ring">{avatarNode}</span>
        <span
          className="ic-chief-crown-ornament"
          role="img"
          aria-label={crownLabel}
          title={crownLabel}
          data-testid={crownTestId}
        >
          <ChiefCrownEmblem />
        </span>
      </span>
    )
  }

  const renderChiefMeta = ag => {
    const agPrimary = ag.modelConfigs?.[0] || ag
    const eng = formatHarnessLabel(agPrimary?.harness || ag.harness, harnessOptions)
    const modelShort = formatModelDisplayName(agPrimary?.model || ag.model || '')
    return modelShort ? `${eng} · ${modelShort}` : eng
  }

  return (
    <div className="ic-page-scroll" data-testid="agents-view">
      <div className="ic-page-inner ic-agents-drill-inner" data-testid="agents-master-detail">
        {viewMode === 'overview' ? (
          <div className="ic-agents-overview" data-testid="agents-overview">
            <div className="ic-agents-topbar">
              <div className="ic-agents-topbar-title ic-page-head-text">
                <div className="ic-eyebrow">AGENT TEAM</div>
                <h1 className="ic-page-title">{translate('nav.agents')}</h1>
                <div className="ic-hint">{translate('agents.chooseTheLeadOrACollaborator')}</div>
              </div>
              <button
                type="button"
                className="ic-btn primary"
                onClick={startCreate}
                data-testid="btn-new-agent"
              >
                <Plus size={15} />
                {translate('agents.newAgent')}
              </button>
            </div>

            <div className="ic-agents-tiers" data-testid="agents-list-pane">
              {chiefAgent && (() => {
                const agCooling = (chiefAgent.cooldowns || []).filter(c => Number(c.untilMs || 0) > now)
                return (
                  <section className="ic-agents-tier" aria-label={translate('agents.lead')} data-testid="agents-chief-card">
                    <div className="ic-agents-tier-label">{translate('agents.lead')}</div>
                    <button
                      type="button"
                      className="ic-agent-chief-tile"
                      onClick={() => selectAgent(chiefAgent)}
                      data-testid={`agent-list-item-${chiefAgent.id}`}
                    >
                      {renderChiefAvatarFrame(
                        <AgentAvatar
                          agent={chiefAgent}
                          size={54}
                          className="ic-agent-list-avatar"
                          testId={`agent-list-avatar-${chiefAgent.id}`}
                        />,
                        'chief-avatar-frame',
                        'chief-avatar-crown',
                      )}
                      <div className="ic-agent-tile-info">
                        <div className="ic-agent-tile-head">
                          <span className="ic-agent-tile-name is-chief">{chiefAgent.name}</span>
                          <span className="ic-badge accent" title={translate('agents.chiefOrchestrationHint')}>
                            {translate('agents.leadShort')}
                          </span>
                          <span
                            className="ic-badge ic-chief-role-badge"
                            data-testid="chief-orchestration-badge"
                            title={translate('agents.chiefOrchestrationHint')}
                          >
                            <OrbitAgentsIcon size={11} />
                            <span>{translate('agents.chiefPlatformRole')}</span>
                          </span>
                          {!phone && agCooling.length > 0 && (
                            <span className="ic-badge warn">
                              <Snowflake size={10} />
                              {translate('agents.coolingDown')}
                            </span>
                          )}
                        </div>
                        <div className="ic-agent-tile-foot">
                          <div className="ic-agent-tile-sub ic-mono">{renderChiefMeta(chiefAgent)}</div>
                          {phone && <AgentStatus agent={chiefAgent} state={state} />}
                        </div>
                      </div>
                      <ChevronRight size={17} className="ic-agent-tile-arrow" aria-hidden="true" />
                    </button>
                  </section>
                )
              })()}

              <section className="ic-agents-tier" aria-label={translate('agents.collaborators')}>
                <div className="ic-agents-tier-label">
                  {translate('agents.collaborators')} <span className="ic-mono">({teamMembers.length})</span>
                </div>
                {teamMembers.length === 0 ? (
                  <div className="ic-dashed-card compact ic-empty-state" data-testid="agents-empty">
                    <NoAgentsIllustration size={64} />
                    <p className="ic-dashed-desc">{chiefAgent ? translate('agents.noCollaboratorsYetClickNewAgent') : translate('agents.noAgentsYetClickNewAgent')}</p>
                  </div>
                ) : (
                  <div className="ic-agents-tile-grid">
                    {teamMembers.map(ag => {
                      const agCooling = (ag.cooldowns || []).filter(c => Number(c.untilMs || 0) > now)
                      const roleLabel = roleName(ag) || ROLE_LABELS[ag.role] || ag.role
                      return (
                        <button
                          key={ag.id}
                          type="button"
                          className="ic-agent-member-tile"
                          onClick={() => selectAgent(ag)}
                          data-testid={`agent-list-item-${ag.id}`}
                        >
                          <AgentAvatar
                            agent={ag}
                            size={44}
                            className="ic-agent-list-avatar"
                            testId={`agent-list-avatar-${ag.id}`}
                          />
                          <div className="ic-agent-tile-info">
                            <span className="ic-agent-tile-name">{ag.name}</span>
                            <span className="ic-agent-tile-sub">
                              {roleLabel}
                              {!phone && agCooling.length > 0 ? translate('agents.coolingDown2') : ''}
                            </span>
                          </div>
                          {phone && <AgentStatus agent={ag} state={state} />}
                          <ChevronRight size={15} className="ic-agent-tile-arrow" aria-hidden="true" />
                        </button>
                      )
                    })}
                  </div>
                )}
              </section>
            </div>
          </div>
        ) : (
          <section className="ic-agents-detail-pane ic-agents-detail-level2" aria-label={translate('agents.agentEditor')} data-testid="agents-detail-pane">
            {draft && (
              <form className="ic-agent-form" onSubmit={handleSave}>
                <div className="ic-agent-back-bar">
                  <button
                    type="button"
                    className="ic-btn sm ghost"
                    onClick={() => returnToOverview(false)}
                    data-testid="btn-agent-back"
                  >
                    <ArrowLeft size={14} aria-hidden="true" />
                    {translate('agents.backToAgentTeam')}
                  </button>
                  <nav className="ic-settings-crumb" aria-label={translate('agents.currentLocation')}>
                    <button type="button" className="ic-settings-crumb-link" onClick={() => returnToOverview(false)}>
                      {translate('nav.agents')}
                    </button>
                    <ChevronRight size={12} aria-hidden="true" />
                    <span aria-current="page">{draft.name.trim() || (creating ? translate('agents.newAgent') : translate('common.unnamedAgent'))}</span>
                  </nav>
                  {confirmLeaveDirty ? (
                    <div className="ic-agent-leave-confirm" role="alert">
                      <span>{translate('agents.unsavedChanges')}</span>
                      <button type="button" className="ic-btn sm ghost" onClick={() => setConfirmLeaveDirty(false)}>{translate('agents.keepEditing')}</button>
                      <button type="button" className="ic-btn sm danger" onClick={() => returnToOverview(true)}>{translate('agents.discardAndReturn')}</button>
                    </div>
                  ) : dirty && (
                    <button
                      type="submit"
                      className="ic-btn sm primary ic-agent-top-save"
                      disabled={saving}
                    >
                      <Save size={12} />
                      <span>{saving ? translate('common.saving') : (creating ? translate('common.create') : translate('common.save'))}</span>
                    </button>
                  )}
                </div>

              {/* Hero Identity Header */}
              <div className="ic-agent-detail-head">
                <div className="ic-agent-detail-identity">
                  {(() => {
                    const detailAvatar = (
                      <AgentAvatar
                        avatar={draft.avatar}
                        id={draft.id || 'draft-new'}
                        role={draft.role}
                        name={draft.name}
                        size={54}
                        testId="agent-detail-avatar"
                      />
                    )
                    return isSelectedChief
                      ? renderChiefAvatarFrame(detailAvatar, 'chief-detail-avatar-frame', 'chief-detail-crown')
                      : detailAvatar
                  })()}
                  <div className="ic-agent-detail-title-col">
                    <div className="ic-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                      <h2 className="ic-agent-detail-name">
                        {draft.name.trim() || (creating ? translate('agents.newAgent') : translate('common.unnamedAgent'))}
                      </h2>
                      <span
                        className={`ic-badge ${isSelectedChief ? 'accent' : ''}`}
                        title={isSelectedChief ? translate('agents.chiefOrchestrationHint') : undefined}
                      >
                        {draftRoleLabel.trim() || ROLE_LABELS[draft.role] || draft.role}
                      </span>
                      {isSelectedChief && (
                        <span
                          className="ic-badge ic-chief-role-badge"
                          data-testid="chief-detail-orchestration-badge"
                          title={translate('agents.chiefOrchestrationHint')}
                        >
                          <OrbitAgentsIcon size={11} />
                          <span>{translate('agents.chiefPlatformRole')}</span>
                        </span>
                      )}
                      {!creating && selectedAgent?.isBuiltin && <span className="ic-badge">{translate('agents.builtIn')}</span>}
                      {dirty && <span className="ic-badge warn">{translate('agents.unsaved')}</span>}
                    </div>
                    <div className="ic-agent-detail-subrow">
                      {!creating && selectedAgent?.id && (
                        <button
                          type="button"
                          className="ic-agent-id-copy"
                          onClick={handleCopyId}
                          title={translate('agents.copyAgentId')}
                          data-testid="btn-copy-agent-id"
                        >
                          <span className="ic-mono">{selectedAgent.id}</span>
                          {copiedId ? <Check size={11} /> : <Copy size={11} />}
                        </button>
                      )}
                      <span className="ic-badge" title={translate('agents.primaryWorkspacePermissions')}>
                        <Shield size={11} />
                        {formatSandboxLabel(primaryCfg?.sandbox)}
                      </span>
                      {primaryCfg && (
                        <span className="ic-badge" title={translate('agents.primaryReasoningEffort')}>{formatEffortLabel(primaryCfg.effort)}</span>
                      )}
                      {primaryWindow != null && (
                        <span
                          className="ic-badge info ic-mono"
                          data-testid={`agent-context-window-${draft.id || 'new'}`}
                          title={translate('agents.primaryModelContextTokens', { value: primaryWindow.toLocaleString() })}
                        >
                          {translate('agents.context')} {formatContextWindowLabel(primaryWindow)}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* Active Cooldown Banner */}
              {activeCooldowns.length > 0 && selectedAgent && (
                <div className="ic-card tone-warn ic-agent-cooldown-banner" data-testid="agent-cooldown-banner">
                  <div className="ic-between" style={{ gap: '10px', flexWrap: 'wrap' }}>
                    <div className="ic-row" style={{ gap: '8px' }}>
                      <Snowflake size={15} style={{ color: 'var(--status-warn)', flexShrink: 0 }} />
                      <span style={{ fontSize: '13px', fontWeight: 600 }}>
                        {translate('agents.currently')} {activeCooldowns.length} {translate('agents.modelRoutesCoolingDown')}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="ic-btn sm"
                      onClick={() => handleClearCooldowns(selectedAgent.id)}
                      data-testid="btn-clear-cooldowns"
                    >
                      <RotateCcw size={12} />
                      {translate('agents.clearAllCooldowns')}
                    </button>
                  </div>
                </div>
              )}

              {/* Scrollable Editor Sections */}
              <div className="ic-agent-detail-body">
                {/* Section 1: Avatar & Role Identity */}
                <div className="ic-card ic-agent-section">
                  <div className="ic-agent-section-head">
                    <div className="ic-card-title">
                      <OrbitSparkIcon size={15} />
                      {translate('agents.avatarRole')}
                    </div>
                  </div>

                  <AvatarPicker
                    value={draft.avatar}
                    agentId={draft.id || 'draft-new'}
                    role={draft.role}
                    name={draft.name}
                    onChange={nextAvatar => patchDraft({ avatar: nextAvatar })}
                  />

                  <div className="ic-grid-3">
                    <div className="ic-field">
                      <label className="ic-label" htmlFor="ic-agent-name">{translate('agents.name')}</label>
                      <input
                        id="ic-agent-name"
                        className="ic-input"
                        value={draft.name}
                        onChange={e => patchDraft({ name: e.target.value })}
                        required
                        placeholder={translate('agents.eGFrontendLead')}
                        data-testid="input-agent-name"
                      {...imeGuardProps()}
                      />
                    </div>
                    <div className="ic-field">
                      <label className="ic-label" htmlFor="ic-agent-role-label">{translate('agents.jobTitle')}</label>
                      <input
                        id="ic-agent-role-label"
                        className="ic-input"
                        value={draftRoleLabel}
                        onChange={e => patchDraft({ roleLabel: e.target.value })}
                        placeholder={translate('agents.eGFullStackLead')}
                        data-testid="input-agent-role-label"
                      {...imeGuardProps()}
                      />
                    </div>
                    <div className="ic-field">
                      <label className="ic-label" htmlFor="ic-agent-role">{translate('agents.systemRole')}</label>
                      <select
                        id="ic-agent-role"
                        className="ic-select"
                        value={roleSelectValue(draft.role)}
                        disabled={isBuiltinChief}
                        onChange={e => {
                          const nextRole = e.target.value
                          const nextSandbox = nextRole === 'reviewer' ? 'read-only' : (draft.configs[0]?.sandbox || 'workspace-write')
                          setDraft(prev => {
                            if (!prev) return prev
                            const nextConfigs = prev.configs.map((c, idx) => (idx === 0 ? { ...c, sandbox: nextSandbox } : c))
                            return { ...prev, role: nextRole, configs: nextConfigs }
                          })
                          setDirty(true)
                        }}
                        data-testid="select-agent-role"
                      >
                        <option value="chief">{translate('agents.workspaceLead')}</option>
                        <option value="builder">{translate('agents.developer')}</option>
                        <option value="reviewer">{translate('agents.independentReviewer')}</option>
                        <option value="specialist">{translate('agents.specialist')}</option>
                        <option value="custom">{translate('agents.roleCustomOption')}</option>
                        {!roleSelectValue(draft.role) && (
                          <option value="" disabled>{translate('agents.roleUnknownOption', { role: String(draft.role || '—') })}</option>
                        )}
                      </select>
                    </div>
                  </div>

                  {/* Quick Role Preset Chips */}
                  <div className="ic-role-chip-bar" data-testid="role-preset-chips">
                    <span className="ic-role-chip-label">{translate('agents.rolePresets')}</span>
                    <div className="ic-role-chip-list">
                      {ROLE_PRESETS.map(preset => {
                        const active = draftRoleLabel.trim() === preset.label
                        return (
                          <button
                            key={preset.value}
                            type="button"
                            className={`ic-role-chip ${active ? 'is-active' : ''}`}
                            onClick={() => handleApplyPreset(preset)}
                            data-testid={`role-chip-${preset.value}`}
                          >
                            {preset.label}
                          </button>
                        )
                      })}
                    </div>
                  </div>

                  <div className="ic-field">
                    <label className="ic-label" htmlFor="ic-agent-desc">{translate('agents.responsibilities')}</label>
                    <textarea
                      id="ic-agent-desc"
                      className="ic-textarea"
                      rows={2}
                      value={draft.description}
                      onChange={e => patchDraft({ description: e.target.value })}
                      placeholder={translate('agents.describeExpertiseCollaborationAndBoundariesThe')}
                      data-testid="input-agent-description"
                      {...imeGuardProps()}
                    />
                  </div>
                </div>

                {/* Section 2: Unified Model & Fallback Chain (No duplicate primary listing) */}
                <div className="ic-card ic-agent-section" data-testid="agent-model-chain-section">
                  <div className="ic-card-head">
                    <div>
                      <div className="ic-card-title">
                        <SlidersHorizontal size={15} />
                        {translate('agents.primaryModelFallbacks')}
                      </div>
                      <div className="ic-hint">
                        {translate('agents.theFirstRouteIsPrimaryThe')} {draft.configs.length} {translate('agents.routesEnd')}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="ic-btn sm"
                      disabled={draft.configs.length >= 8}
                      onClick={addConfig}
                      data-testid="btn-add-fallback-line"
                    >
                      <Plus size={13} />
                      {translate('agents.addFallback')}
                    </button>
                  </div>

                  <div className="ic-agent-failover-bar">
                    <label className="ic-switch">
                      <input
                        type="checkbox"
                        checked={Boolean(draft.autoFallback)}
                        onChange={e => patchDraft({ autoFallback: e.target.checked })}
                        data-testid="toggle-auto-fallback"
                      />
                      <span>{translate('agents.switchToTheNextRouteOn')}</span>
                    </label>
                    {draft.role === 'reviewer' && (
                      <div className="ic-agent-cross-family" data-testid="agent-cross-family-review">
                        <label className="ic-switch">
                          <input
                            type="checkbox"
                            checked={draft.crossFamilyReview !== false}
                            onChange={e => patchDraft({ crossFamilyReview: e.target.checked })}
                            aria-describedby="ic-cross-family-hint"
                            data-testid="toggle-cross-family-review"
                          />
                          <span>{translate('agents.crossFamilyReview')}</span>
                          <span className="ic-badge neutral ic-agent-cross-family-default">{translate('agents.crossFamilyReviewDefault')}</span>
                        </label>
                        <p id="ic-cross-family-hint" className="ic-hint ic-agent-cross-family-hint" data-testid="cross-family-review-hint">
                          {translate('agents.crossFamilyReviewHint')}
                        </p>
                      </div>
                    )}
                    <div className="ic-agent-cooldown-inputs">
                      <div className="ic-field">
                        <label className="ic-label" htmlFor="ic-model-cd">
                          {translate('agents.failureCooldownMin')} {formatCooldownDuration(draft.modelCooldownMinutes)}{translate('punctuation.close')}
                        </label>
                        <input
                          id="ic-model-cd"
                          type="number"
                          min={0}
                          max={43200}
                          className="ic-input"
                          value={draft.modelCooldownMinutes}
                          onChange={e => patchDraft({ modelCooldownMinutes: Number(e.target.value) })}
                        />
                      </div>
                      <div className="ic-field">
                        <label className="ic-label" htmlFor="ic-quota-cd">
                          {translate('agents.quotaCooldownDays')}
                        </label>
                        <input
                          id="ic-quota-cd"
                          type="number"
                          min={0}
                          max={30}
                          step="any"
                          className="ic-input"
                          value={draft.quotaCooldownDays}
                          onChange={e => patchDraft({
                            quotaCooldownDays: Number(e.target.value),
                            quotaDaysEdited: true,
                          })}
                        />
                      </div>
                    </div>
                  </div>

                  <div className="ic-agent-chain-list">
                    {draft.configs.map((cfg, idx) => {
                      const cooling = activeCooldowns.find(c => c.configId === cfg.id)
                      const cfgWin = cfg.model
                        ? resolveModelContextWindow(mergedModelWindows, cfg.model, catalog.models)
                        : null
                      const advOpen = Boolean(
                        expandedAdvanced[cfg.id || idx]
                        || cfg.authMode === 'custom'
                        || cfg.baseUrl
                        || cfg.profile
                        || cfg.customModel,
                      )
                      return (
                        <div key={cfg.id || idx} className={`ic-chain-card ${idx === 0 ? 'is-primary' : ''}`} data-testid={`model-line-${idx}`}>
                          <div className="ic-between" style={{ gap: '8px', flexWrap: 'wrap' }}>
                            <div className="ic-row" style={{ gap: '6px', flex: 1, minWidth: '180px' }}>
                              <span className={`ic-badge ${idx === 0 ? 'accent' : ''}`}>
                                {idx === 0 ? translate('agents.primaryRoute') : translate('agents.fallback', { idx })}
                              </span>
                              <span className="ic-chain-route-title" title={cfg.model || translate('agents.defaultModel', { value: formatHarnessLabel(cfg.harness || defaultHarness, harnessOptions) })}>
                                {formatModelDisplayName(cfg.model) || translate('agents.defaultModel', { value: formatHarnessLabel(cfg.harness || defaultHarness, harnessOptions) })}
                              </span>
                              <span className="ic-badge">{formatEffortLabel(cfg.effort)}</span>
                              {cfgWin != null && (
                                <span
                                  className="ic-badge info ic-mono"
                                  title={translate('agents.contextWindowTokens', { value: cfgWin.toLocaleString() })}
                                >
                                  {formatContextWindowLabel(cfgWin)} {translate('common.window')}
                                </span>
                              )}
                              {cooling && selectedAgent && (
                                <span className="ic-badge warn">
                                  <Snowflake size={10} />
                                  {translate('agents.coolingDownUntil')} {formatShanghaiTime(cooling.untilMs)}
                                  <button
                                    type="button"
                                    className="ic-chain-clear-cd"
                                    onClick={() => handleClearCooldowns(selectedAgent.id, cfg.id)}
                                    title={translate('agents.clearThisCooldownNow')}
                                  >
                                    {translate('agents.clear')}
                                  </button>
                                </span>
                              )}
                            </div>

                            <div className="ic-row" style={{ gap: '2px', flexShrink: 0 }}>
                              <button
                                type="button"
                                className="ic-btn icon sm ghost"
                                disabled={idx === 0}
                                onClick={() => moveConfig(idx, -1)}
                                title={translate('agents.moveUp')}
                                aria-label={translate('agents.moveUp')}
                              >
                                <ArrowUp size={13} />
                              </button>
                              <button
                                type="button"
                                className="ic-btn icon sm ghost"
                                disabled={idx === draft.configs.length - 1}
                                onClick={() => moveConfig(idx, 1)}
                                title={translate('agents.moveDown')}
                                aria-label={translate('agents.moveDown')}
                              >
                                <ArrowDown size={13} />
                              </button>
                              <button
                                type="button"
                                className="ic-btn icon sm ghost"
                                disabled={draft.configs.length <= 1}
                                onClick={() => removeConfig(idx)}
                                title={translate('agents.removeRoute')}
                                aria-label={translate('agents.removeRoute')}
                              >
                                <Trash2 size={13} />
                              </button>
                            </div>
                          </div>

                          <div className="ic-grid-3">
                            <div className="ic-field">
                              <label className="ic-label">{translate('agents.engine')}</label>
                              <select
                                className="ic-select"
                                value={cfg.harness || defaultHarness}
                                onChange={e => updateConfig(idx, { harness: e.target.value, model: '', provider: '', effort: '', label: '' })}
                              >
                                {harnessOptions.map(h => {
                                  const st = h.status ? harnessState(h) : ''
                                  const tag = st && st !== 'available' ? translate('punctuation.parentheses', { text: statusMeta(st).label }) : ''
                                  const isCurrent = h.id === (cfg.harness || defaultHarness)
                                  return (
                                    <option key={h.id} value={h.id} disabled={st === 'not-installed' && !isCurrent}>
                                      {formatHarnessLabel(h.id, harnessOptions)}{tag}
                                    </option>
                                  )
                                })}
                              </select>
                            </div>
                            <div className="ic-field">
                              <label className="ic-label">{translate('agents.workspacePermissions')}</label>
                              <select
                                className="ic-select"
                                value={cfg.sandbox || 'workspace-write'}
                                onChange={e => updateConfig(idx, { sandbox: e.target.value })}
                              >
                                {CLEAN_SANDBOX_OPTIONS.map(opt => (
                                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                                ))}
                              </select>
                            </div>
                            <div className="ic-field">
                              <label className="ic-label">{translate('agents.authentication')}</label>
                              <select
                                className="ic-select"
                                value={cfg.authMode || 'native'}
                                onChange={e => updateConfig(idx, { authMode: e.target.value })}
                              >
                                {CLEAN_AUTH_OPTIONS.map(opt => (
                                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                                ))}
                              </select>
                            </div>
                          </div>

                          {(() => {
                            const rowHarness = cfg.harness || defaultHarness
                            const rowModels = filterModelsForHarness(catalog.models, rowHarness)
                            const matchedModel = rowModels.find(m => typeof m === 'object' && (m.id === cfg.model || m.model === cfg.model)) || null
                            const effortOpts = effortOptionsForModel(matchedModel)
                            const currentEffort = cfg.effort ? formatEffortLabel(cfg.effort) : ''
                            const selected = effortOpts.find(opt => opt.value === currentEffort)
                            const refreshEfforts = async () => {
                              if (!cfg.model || refreshingHarness) return
                              const full = await refreshMissingEfforts(rowHarness, effortOpts, rpc, harnessOptions)
                              if (full && mountedRef.current) setCatalog(full)
                            }
                            const isRefreshing = refreshingHarness === rowHarness
                            return (
                              <div className="ic-grid-2">
                                <div className="ic-field">
                                  <div className="ic-label-row">
                                    <label className="ic-label">
                                      {translate('agents.model')}{rowModels.length > 0 ? translate('agents.discovered', { count: rowModels.length }) : ''}
                                    </label>
                                    <button
                                      type="button"
                                      className="ic-btn ghost sm ic-inline-refresh"
                                      disabled={Boolean(refreshingHarness)}
                                      onClick={() => handleRefreshModels(rowHarness)}
                                      title={translate('agents.scanThisEngineForModels')}
                                      data-testid={`btn-refresh-models-${idx}`}
                                    >
                                      <RefreshCw size={11} className={isRefreshing ? 'ic-spin' : ''} />
                                      <span>{isRefreshing ? translate('agents.scanning') : translate('agents.refresh')}</span>
                                    </button>
                                  </div>
                                  <ModelCombobox
                                    key={rowHarness}
                                    value={cfg.model || ''}
                                    models={rowModels}
                                    refreshing={isRefreshing}
                                    refreshDisabled={Boolean(refreshingHarness)}
                                    placeholder={rowModels.length ? translate('agents.showAllModelsOrTypeTo') : translate('agents.leaveBlankForTheEngineDefault')}
                                    onOpen={refreshEfforts}
                                    onChange={nextModel => {
                                      const next = rowModels.find(m => m.id === nextModel)
                                      const keep = nextModel === cfg.model || effortOptionsForModel(next).some(opt => opt.value === currentEffort)
                                      const effort = keep ? cfg.effort : ''
                                      updateConfig(idx, { model: nextModel, effort, provider: '', label: '' })
                                    }}
                                    onRefresh={() => handleRefreshModels(rowHarness)}
                                    testId={`agent-model-combobox-${idx}`}
                                  />
                                </div>
                                <div className="ic-field">
                                  <label className="ic-label" htmlFor={`agent-effort-${idx}`}>{translate('agents.reasoningEffort')}</label>
                                  <select
                                    className="ic-select"
                                    id={`agent-effort-${idx}`}
                                    onFocus={refreshEfforts}
                                    onPointerDown={refreshEfforts}
                                    value={selected?.value || ''}
                                    onChange={e => updateConfig(idx, { effort: e.target.value })}
                                  >
                                    {effortOpts.map(opt => (
                                      <option key={opt.value} value={opt.value}>{opt.optionText}</option>
                                    ))}
                                  </select>
                                  {effortOpts.length === 1 && <span className="ic-hint">{translate('models.effortUnreported')}</span>}
                                  {!selected && (
                                    <div className="ic-hint">
                                      {translate('agents.unlistedEffort', { effort: formatEffortLabel(cfg.effort) })}
                                      <button type="button" className="ic-btn ghost sm" onClick={() => updateConfig(idx, { effort: '' })}>
                                        {translate('agents.resetEffort')}
                                      </button>
                                    </div>
                                  )}
                                </div>
                              </div>
                            )
                          })()}

                          <div className="ic-chain-adv-wrap">
                            <button
                              type="button"
                              className="ic-chain-adv-toggle"
                              onClick={() => setExpandedAdvanced(prev => ({ ...prev, [cfg.id || idx]: !advOpen }))}
                            >
                              {advOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                              <span>{translate('agents.advancedEndpointEnvironment')}{formatAuthModeLabel(cfg.authMode)}{translate('punctuation.close')}</span>
                            </button>

                            {advOpen && (
                              <div className="ic-chain-adv-grid">
                                <div className="ic-field">
                                  <label className="ic-label" htmlFor={`agent-profile-${idx}`}>{translate('agents.profileOptional')}</label>
                                  <input
                                    id={`agent-profile-${idx}`}
                                    data-testid={`agent-profile-input-${idx}`}
                                    className="ic-input ic-mono"
                                    value={cfg.profile || ''}
                                    onChange={e => updateConfig(idx, { profile: e.target.value })}
                                    placeholder={translate('agents.leaveBlankToInheritTheDefault')}
                                    {...imeGuardProps()}
                                  />
                                  <span className="ic-hint" data-testid={`agent-profile-hint-${idx}`}>
                                    {(cfg.harness || defaultHarness) === 'hermes-acp'
                                      ? translate('agents.hermesProfileHint')
                                      : translate('agents.profileOnlyHermesHint')}
                                  </span>
                                </div>
                                <div className="ic-field">
                                  <label className="ic-label">{translate('agents.endpointUrlRequiredForCustomEndpoints')}</label>
                                  <input
                                    className="ic-input ic-mono"
                                    value={cfg.baseUrl || ''}
                                    onChange={e => updateConfig(idx, { baseUrl: e.target.value })}
                                    placeholder="https://api.example.com/v1"
                                  />
                                </div>
                                <label className="ic-switch">
                                  <input
                                    type="checkbox"
                                    checked={Boolean(cfg.customModel)}
                                    onChange={e => updateConfig(idx, { customModel: e.target.checked })}
                                  />
                                  <span>{translate('agents.forceCustomModelIdPassthrough')}</span>
                                </label>
                              </div>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>

                {/* Section 3: Policy & System Prompt */}
                <div className="ic-card ic-agent-section">
                  <div className="ic-card-title">
                    <Shield size={15} />
                    {translate('agents.approvalsInstructions')}
                  </div>

                  <div className="ic-field" style={{ maxWidth: '320px' }}>
                    <label className="ic-label" htmlFor="ic-agent-approval">{translate('agents.toolApprovalPolicy')}</label>
                    <select
                      id="ic-agent-approval"
                      className="ic-select"
                      value={draft.approvalPolicy}
                      onChange={e => patchDraft({ approvalPolicy: e.target.value })}
                    >
                      {CLEAN_APPROVAL_OPTIONS.map(opt => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  </div>

                  <div className="ic-field">
                    <div className="ic-between">
                      <label className="ic-label" htmlFor="ic-agent-prompt">{translate('agents.additionalSystemPrompt')}</label>
                      <span className="ic-hint ic-mono">{draft.systemPrompt.length} {translate('agents.characters')}</span>
                    </div>
                    <textarea
                      id="ic-agent-prompt"
                      className="ic-textarea"
                      rows={4}
                      value={draft.systemPrompt}
                      onChange={e => patchDraft({ systemPrompt: e.target.value })}
                      placeholder={translate('agents.optionalEngineeringStandardsCodeStyleOr')}
                      data-testid="input-agent-system-prompt"
                      {...imeGuardProps()}
                    />
                  </div>
                </div>
              </div>

              {/* Sticky Footer with Two-Step Delete Confirmation */}
              <div className="ic-agent-detail-foot">
                <div className="ic-agent-delete-area">
                  {canDelete && (
                    confirmDeleteId === selectedAgent.id ? (
                      <div className="ic-delete-confirm-bar" role="alert" data-testid="agent-delete-confirm-box">
                        <AlertTriangle size={14} style={{ color: 'var(--status-danger)', flexShrink: 0 }} />
                        <span className="ic-delete-confirm-text">
                          {translate('agents.deleteStart')}{selectedAgent.name}{translate('agents.deleteEnd')}
                        </span>
                        <button
                          type="button"
                          className="ic-btn sm ghost"
                          disabled={deleting}
                          onClick={() => setConfirmDeleteId('')}
                          data-testid="btn-cancel-delete-agent"
                        >
                          {translate('common.cancel')}
                        </button>
                        <button
                          type="button"
                          className="ic-btn sm danger"
                          disabled={deleting}
                          onClick={handleConfirmDelete}
                          data-testid="btn-confirm-delete-agent"
                        >
                          <Trash2 size={12} />
                          {deleting ? translate('common.deleting') : translate('common.confirmDelete')}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="ic-btn sm ghost ic-btn-danger-ghost"
                        onClick={() => setConfirmDeleteId(selectedAgent.id)}
                        data-testid="btn-delete-agent-trigger"
                      >
                        <Trash2 size={13} />
                        {translate('agents.deleteAgent')}
                      </button>
                    )
                  )}
                </div>

                <div className="ic-row" style={{ gap: '8px' }}>
                  {dirty && (
                    <button
                      type="button"
                      className="ic-btn sm"
                      onClick={handleReset}
                      disabled={saving}
                      data-testid="btn-reset-agent"
                    >
                      {creating ? translate('agents.cancelCreation') : translate('agents.undoChanges')}
                    </button>
                  )}
                  <button
                    type="submit"
                    className="ic-btn primary"
                    disabled={saving}
                    data-testid="btn-save-agent"
                  >
                    <Save size={14} />
                    {saving ? translate('common.saving') : (creating ? translate('agents.createAgent') : translate('agents.saveConfiguration'))}
                  </button>
                </div>
                </div>
              </form>
            )}
          </section>
        )}
      </div>
    </div>
  )
}
