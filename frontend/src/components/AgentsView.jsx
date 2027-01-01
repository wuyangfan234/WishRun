import NumberField from './NumberField.jsx'
import { Checkbox } from './affectui/checkbox-clean.tsx'
import { Choice, EngineChoice } from './FormChoice.jsx'
import { roleName } from '../lib/i18n/kernel.js'
import { localeTag, t as translate, tZh } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  CodeXml,
  Crown,
  UserRound,
  Wrench,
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
  fetchAccounts,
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
import CopyMark, { useCopied } from './CopyMark.jsx'
import { effortEntry, effortOptionsForModel, uniqueModels } from '../lib/model-picker.js'
import { SPEED_TIERS, normalizeSpeedMode } from '../../../src/shared/speed-mode.mjs'
import ModelCombobox from './ModelCombobox.jsx'
import EffortSlider, { UnlistedEffort } from './EffortSlider.jsx'
import ConfirmDialog from './ConfirmDialog.jsx'
import useBackLayer from './useBackLayer.js'
import { agentStatus } from '../lib/agent-status.js'
import { LAYER } from '../lib/phone-nav.js'
import { defaultAgentHarness, splitHarnessesByInstall, statusMeta } from '../lib/harness-matrix.js'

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
    speedMode: 'inherit',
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

const SPEED_NAMES = { fast: 'Fast', ultrafast: 'Ultrafast' }

/** #482 Codex speed tier of one route. `tiers` is what the catalog lists for its model, undefined when it does not say. */
function SpeedField({ idx, mode, tiers, onChange }) {
  const missing = tier => Array.isArray(tiers) && !tiers.includes(tier)
  const label = tier => missing(tier)
    ? translate('agents.speedMissing', { tier: SPEED_NAMES[tier] })
    : translate(tier === 'fast' ? 'agents.speedFast' : 'agents.speedUltrafast')
  const hint = SPEED_TIERS.includes(mode) && missing(mode)
    ? translate('agents.speedMissingHint', { tier: SPEED_NAMES[mode] })
    : translate('agents.speedHint')
  return (
    <div className="ic-field" data-testid={`agent-speed-field-${idx}`}>
      <label className="ic-label" htmlFor={`agent-speed-${idx}`}>{translate('agents.speed')}</label>
      <Choice
        id={`agent-speed-${idx}`}
        aria-label={translate('agents.speed')}
        aria-describedby={`agent-speed-hint-${idx}`}
        value={mode}
        onChange={onChange}
        data-testid={`agent-speed-${idx}`}
        options={[
          { value: 'inherit', label: translate('agents.speedInherit'), description: translate('agents.speedInheritHint') },
          ...SPEED_TIERS.map(tier => ({ value: tier, label: label(tier), disabled: missing(tier) && mode !== tier })),
          { value: 'off', label: translate('agents.speedStandard'), description: translate('agents.speedStandardHint') },
        ]}
      />
      <span className="ic-hint" id={`agent-speed-hint-${idx}`}>{hint}</span>
    </div>
  )
}

/** Phones: running / engine fault / cooling / idle at the end of an Agent's card. */
function AgentStatus({ agent, state }) {
  const { kind, count, engine } = agentStatus(agent, state)
  const text = kind === 'running' ? translate('mobile.agentRunning', { count })
    : kind === 'fault' ? statusMeta(engine).label
      : translate(kind === 'cooling' ? 'agents.coolingDown' : 'mobile.agentIdle')
  return <span className={`ic-agent-status is-${kind}`} data-testid={`agent-status-${agent.id}`}>{text}</span>
}

// #578 Only the administrator changes a team. Its owner may read how it is set up.
function Fields({ readOnly, children }) {
  if (!readOnly) return children
  return (
    <fieldset disabled className="ic-agent-readonly" data-testid="agent-readonly">
      <p className="ic-hint">{translate('agents.readOnlyTeam')}</p>
      {children}
    </fieldset>
  )
}

// Keep the same fields and draft on both layouts. The primary model belongs with
// the name and responsibilities on phones, not behind the fallback controls.
function EditorSections({ phone, avatar, basics, presets, description, options, routes, policy }) {
  if (phone) return (
    <div className="ic-agent-detail-body">
      <details open>
        <summary>{translate('agents.basicInfo')}</summary>
        <div className="ic-card ic-agent-section">
          {basics}{description}{routes[0]}
        </div>
      </details>
      <details>
        <summary>{translate('agents.avatarRole')}</summary>
        <div className="ic-card ic-agent-section">{avatar}{presets}</div>
      </details>
      <details data-testid="agent-model-chain-section">
        <summary data-testid="agent-fallback-toggle">{translate('agents.fallbackSettings', { count: routes.length - 1 })}</summary>
        <div className="ic-card ic-agent-section">
          {options}
          <div className="ic-agent-chain-list">{routes.slice(1)}</div>
        </div>
      </details>
      <details>
        <summary data-testid="agent-policy-toggle">{translate('agents.approvalsInstructions')}</summary>
        <div className="ic-card ic-agent-section">{policy}</div>
      </details>
    </div>
  )
  return (
    <div className="ic-agent-detail-body">
      <div className="ic-card ic-agent-section">
        <div className="ic-agent-section-head">
          <div className="ic-card-title"><OrbitSparkIcon size={15} />{translate('agents.avatarRole')}</div>
        </div>
        {avatar}{basics}{presets}{description}
      </div>
      <div className="ic-card ic-agent-section" data-testid="agent-model-chain-section">
        {options}
        <div className="ic-agent-chain-list">{routes}</div>
      </div>
      <div className="ic-card ic-agent-section">
        <div className="ic-card-title"><Shield size={15} />{translate('agents.approvalsInstructions')}</div>
        {policy}
      </div>
    </div>
  )
}

export default function AgentsView({ createRequested = false, onCreateHandled, state, readOnly = false, several = false, phone = false, catalogRevision = 0, selectedId, setSelectedId, onStateUpdated, onDirtyChange, onConfirmLeave, notify }) {
  const [catalog, setCatalog] = useState({ harnesses: [], models: [], modelWindows: {} })
  const [refreshingHarness, setRefreshingHarness] = useState('')
  const [creating, setCreating] = useState(false)
  const viewMode = creating || selectedId ? 'detail' : 'overview'
  const [draft, setDraft] = useState(null)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [copiedId, markIdCopied] = useCopied()
  const [confirmDeleteId, setConfirmDeleteId] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [expandedAdvanced, setExpandedAdvanced] = useState({})
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      onDirtyChange?.(false)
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
      const count = uniqueModels(filterModelsForHarness(full.models || [], target)).length
      notify?.(translate('agents.foundModels', { first: formatHarnessLabel(target, full.harnesses || harnessOptions), count }), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setRefreshingHarness('')
    }
  }

  // #578 The administrator also looks after the teams of the other accounts. The state holds only their own.
  const [accounts, setAccounts] = useState([])
  const [team, setTeam] = useState({ id: '', agents: null })
  useEffect(() => {
    if (!several) {
      setAccounts([])
      setTeam({ id: '', agents: null })
      return undefined
    }
    const controller = new AbortController()
    fetchAccounts(controller.signal).then(setAccounts, err => { if (!controller.signal.aborted) notify?.(String(err?.message || err), 'error') })
    return () => controller.abort()
  }, [several, notify])
  const loadTeam = async id => setTeam({ id, agents: id ? (await rpc('list-account-agents', { accountId: id })).agents : null })
  const pickTeam = id => loadTeam(id).catch(err => notify?.(String(err?.message || err), 'error'))
  const teamName = team.id && translate('agents.teamOf', { username: accounts.find(a => a.id === team.id)?.username || '' })
  const applyTeam = async res => {
    if (res?.state) onStateUpdated?.(res.state)
    if (team.id) await loadTeam(team.id)
  }

  const agents = useMemo(() => team.agents || state?.agents || [], [team.agents, state?.agents])
  const chiefAgentId = team.id ? '' : state?.settings?.chiefAgentId || ''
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
      setConfirmDeleteId('')
      setExpandedAdvanced({})
      return
    }
    const current = agents.find(a => a.id === selectedId)
    if (!current) {
      if (selectedId) {
        setSelectedId('')
        setDraft(null)
        setDirty(false)
        setConfirmDeleteId('')
        setExpandedAdvanced({})
      }
    } else if (!dirty) {
      setDraft(buildDraftFromAgent(current, defaultHarness))
    }
  }, [agents, selectedId, setSelectedId, creating, dirty, defaultHarness])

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

  const returnToOverview = useCallback(async (force = false) => {
    if (!force && dirty && !await onConfirmLeave()) return
    setCreating(false)
    setSelectedId('')
    setDraft(null)
    setDirty(false)
    setConfirmDeleteId('')
    setExpandedAdvanced({})
  }, [dirty, onConfirmLeave, setSelectedId])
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
    setConfirmDeleteId('')
    setExpandedAdvanced({})
  }

  const startCreate = () => {
    setCreating(true)
    setSelectedId('')
    setDraft(buildDraftFromAgent(null, defaultHarness))
    setDirty(true)
    setConfirmDeleteId('')
    setExpandedAdvanced({})
  }

  useEffect(() => {
    if (!createRequested) return
    if (!readOnly && !saving) startCreate()
    onCreateHandled?.()
  }, [createRequested, onCreateHandled])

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
      markIdCopied(selectedAgent.id)
      notify?.(translate('agents.agentIdCopied', { id: selectedAgent.id }), 'success')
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
        ...(!creating && selectedAgent?.id ? { id: selectedAgent.id } : team.id ? { accountId: team.id } : {}),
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
      await applyTeam(res)
      const savedAgent = res?.agent || null
      if (savedAgent?.id) {
        setCreating(false)
        setSelectedId(savedAgent.id)
        setDraft(buildDraftFromAgent(savedAgent, defaultHarness))
      }
      setDirty(false)
      notify?.(translate('agents.savedAgent', { name: savedAgent?.name || draft.name.trim() }), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleConfirmDelete = async () => {
    if (!selectedAgent?.id || confirmDeleteId !== selectedAgent.id || deleting) return
    setDeleting(true)
    try {
      const targetName = selectedAgent.name
      const res = await rpc('delete-agent', { id: selectedAgent.id })
      setConfirmDeleteId('')
      setDirty(false)
      setSelectedId('')
      setDraft(null)
      await applyTeam(res)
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
      await applyTeam(res)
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
  const canDelete = Boolean(!readOnly && !creating && selectedAgent && !isBuiltinChief)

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

  const agentModelLabel = ag => {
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
                <h1 className="ic-page-title">{translate('nav.agents')}</h1>
                <div className="ic-hint">{translate(readOnly ? 'agents.readOnlyTeam' : 'agents.chooseTheLeadOrACollaborator')}</div>
              </div>
              {!readOnly && <div className="ic-row ic-agents-acts">
                {accounts.length > 0 && (
                  <Choice value={team.id} onChange={pickTeam}
                    aria-label={translate('agents.whoseTeam')} data-testid="agents-team"
                    options={[
                      { value: '', label: translate('agents.myTeam') },
                      ...accounts.map(a => ({ value: a.id, label: translate('agents.teamOf', { username: a.username }) })),
                    ]} />
                )}
                <button
                  type="button"
                  className="ic-btn primary"
                  onClick={startCreate}
                  data-testid="btn-new-agent"
                >
                  <Plus size={15} />
                  {translate('agents.newAgent')}
                </button>
              </div>}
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
                          <div className="ic-agent-tile-sub ic-mono">{agentModelLabel(chiefAgent)}</div>
                          {phone && !team.id && <AgentStatus agent={chiefAgent} state={state} />}
                        </div>
                      </div>
                      <svg className="ic-team-orbits" viewBox="0 0 300 120" fill="none" aria-hidden="true">
                        <g transform="translate(168 59) rotate(-22)" stroke="currentColor">
                          <ellipse rx="162" ry="41" opacity=".16" strokeDasharray="3 5" />
                          <ellipse rx="126" ry="31" opacity=".38" />
                          <ellipse rx="89" ry="20" opacity=".25" />
                          <g fill="var(--surface-raised)" strokeWidth="1.5">
                            <circle cx="-89" r="5" />
                            <circle cx="102" cy="18" r="4" />
                          </g>
                          <circle cy="31" r="3" fill="currentColor" />
                          <circle r="16" fill="var(--accent-soft)" strokeWidth="1.5" />
                          <ellipse rx="27" ry="6" transform="rotate(5)" />
                          <circle cx="-7" cy="-6" r="2" fill="currentColor" />
                        </g>
                      </svg>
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
                            {!phone && !team.id && (ag.modelConfigs?.[0]?.model || ag.model) && (
                              <span className="ic-agent-tile-model ic-mono">{agentModelLabel(ag)}</span>
                            )}
                          </div>
                          {phone && !team.id && <AgentStatus agent={ag} state={state} />}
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
                  {dirty && (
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
                      {teamName && <span className="ic-badge info" data-testid="agent-team">{teamName}</span>}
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
                          <CopyMark copied={copiedId === selectedAgent.id} size={11} />
                        </button>
                      )}
                      <span className="ic-badge" title={translate('agents.primaryWorkspacePermissions')}>
                        <Shield size={11} />
                        {formatSandboxLabel(primaryCfg?.sandbox)}
                      </span>
                      {primaryCfg && (
                        <span className="ic-badge ic-effort-summary" title={translate('agents.primaryReasoningEffort')}>{formatEffortLabel(primaryCfg.effort)}</span>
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
                      <span style={{ fontSize: 'var(--fs-sm)', fontWeight: 600 }}>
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
              <Fields readOnly={readOnly}>
              <EditorSections
                key={selectedId}
                phone={phone}
                avatar={
                  <AvatarPicker
                    value={draft.avatar}
                    agentId={draft.id || 'draft-new'}
                    role={draft.role}
                    name={draft.name}
                    onChange={nextAvatar => patchDraft({ avatar: nextAvatar })}
                  />
                }
                basics={
                  <div className="ic-grid-3">
                    <div className="ic-field">
                      <label className="ic-label" htmlFor="ic-agent-name">{translate('agents.name')}</label>
                      <input
                        id="ic-agent-name"
                        autoFocus={creating && !phone}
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
                      <Choice
                        id="ic-agent-role"
                        aria-label={translate('agents.systemRole')}
                        value={roleSelectValue(draft.role)}
                        disabled={isBuiltinChief}
                        onChange={nextRole => {
                          const nextSandbox = nextRole === 'reviewer' ? 'read-only' : (draft.configs[0]?.sandbox || 'workspace-write')
                          setDraft(prev => {
                            if (!prev) return prev
                            const nextConfigs = prev.configs.map((c, idx) => (idx === 0 ? { ...c, sandbox: nextSandbox } : c))
                            return { ...prev, role: nextRole, configs: nextConfigs }
                          })
                          setDirty(true)
                        }}
                        data-testid="select-agent-role"
                        options={[
                          { value: 'chief', label: translate('agents.workspaceLead'), icon: <Crown size={16} /> },
                          { value: 'builder', label: translate('agents.developer'), icon: <CodeXml size={16} /> },
                          { value: 'reviewer', label: translate('agents.independentReviewer'), icon: <Shield size={16} /> },
                          { value: 'specialist', label: translate('agents.specialist'), icon: <Wrench size={16} /> },
                          { value: 'custom', label: translate('agents.roleCustomOption'), icon: <UserRound size={16} /> },
                          ...(!roleSelectValue(draft.role) ? [{
                            value: '', disabled: true, label: translate('agents.roleUnknownOption', { role: String(draft.role || '—') }),
                          }] : []),
                        ]}
                      />
                    </div>
                  </div>
                }
                presets={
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
                }
                description={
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
                }
                options={<>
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
                    <Checkbox checked={Boolean(draft.autoFallback)} onChange={e => patchDraft({ autoFallback: e.target.checked })}
                      data-testid="toggle-auto-fallback" label={translate('agents.switchToTheNextRouteOn')} />
                    {draft.role === 'reviewer' && (
                      <div className="ic-agent-cross-family" data-testid="agent-cross-family-review">
                        <Checkbox checked={draft.crossFamilyReview !== false}
                          onChange={e => patchDraft({ crossFamilyReview: e.target.checked })}
                          aria-describedby="ic-cross-family-hint" data-testid="toggle-cross-family-review"
                          label={<>{translate('agents.crossFamilyReview')}<span className="ic-badge neutral ic-agent-cross-family-default">{translate('agents.crossFamilyReviewDefault')}</span></>}
                        />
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
                        <NumberField id="ic-model-cd" asNumber size="lg" min={0} max={43200} value={draft.modelCooldownMinutes}
                          onChange={modelCooldownMinutes => patchDraft({ modelCooldownMinutes })} />
                      </div>
                      <div className="ic-field">
                        <label className="ic-label" htmlFor="ic-quota-cd">
                          {translate('agents.quotaCooldownDays')}
                        </label>
                        <NumberField id="ic-quota-cd" asNumber size="lg" min={0} max={30} step={0.25} decimal
                          value={draft.quotaCooldownDays} onChange={quotaCooldownDays => patchDraft({ quotaCooldownDays, quotaDaysEdited: true })} />
                      </div>
                    </div>
                  </div>
                </>}
                routes={
                  draft.configs.map((cfg, idx) => {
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
                              <label className="ic-label" htmlFor={`agent-engine-${idx}`}>{translate('agents.engine')}</label>
                              <EngineChoice id={`agent-engine-${idx}`} data-testid={`agent-engine-${idx}`}
                                aria-label={translate('agents.engine')} engines={harnessOptions}
                                value={cfg.harness || defaultHarness}
                                selectable={(h, state) => state !== 'not-installed' || h.id === (cfg.harness || defaultHarness)}
                                onChange={harness => updateConfig(idx, { harness, model: '', provider: '', effort: '', speedMode: 'inherit', label: '' })}
                              />
                            </div>
                            <div className="ic-field">
                              <label className="ic-label" htmlFor={`agent-sandbox-${idx}`}>{translate('agents.workspacePermissions')}</label>
                              <Choice id={`agent-sandbox-${idx}`} aria-label={translate('agents.workspacePermissions')}
                                value={cfg.sandbox || 'workspace-write'} options={CLEAN_SANDBOX_OPTIONS}
                                onChange={sandbox => updateConfig(idx, { sandbox })} />
                            </div>
                            <div className="ic-field">
                              <label className="ic-label" htmlFor={`agent-auth-${idx}`}>{translate('agents.authentication')}</label>
                              <Choice id={`agent-auth-${idx}`} aria-label={translate('agents.authentication')}
                                value={cfg.authMode || 'native'} options={CLEAN_AUTH_OPTIONS}
                                onChange={authMode => updateConfig(idx, { authMode })} />
                            </div>
                          </div>

                          {(() => {
                            const rowHarness = cfg.harness || defaultHarness
                            const rowModels = filterModelsForHarness(catalog.models, rowHarness)
                            const matchedModel = rowModels.find(m => typeof m === 'object' && !(m.autoProvider && cfg.provider)
                              && (m.id === cfg.model || m.model === cfg.model)) || effortEntry(rowModels, rowHarness, cfg)
                            const effortOpts = effortOptionsForModel(matchedModel)
                            const currentEffort = cfg.effort ? formatEffortLabel(cfg.effort) : ''
                            const selected = effortOpts.find(opt => opt.value === currentEffort)
                            const refreshEfforts = async () => {
                              if (!cfg.model || refreshingHarness) return
                              const full = await refreshMissingEfforts(rowHarness, effortOpts, rpc, harnessOptions)
                              if (full && mountedRef.current) setCatalog(full)
                            }
                            const isRefreshing = refreshingHarness === rowHarness
                            const isCodex = rowHarness === 'codex-acp' || harnessOptions.some(h => h.id === rowHarness && h.engine === 'codex')
                            return (
                              <div className={isCodex ? 'ic-grid-3' : 'ic-grid-2'}>
                                <div className="ic-field">
                                  <div className="ic-label-row">
                                    <label className="ic-label">
                                      {translate('agents.model')}{rowModels.length > 0 ? translate('agents.discovered', { count: uniqueModels(rowModels).length }) : ''}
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
                                    provider={cfg.provider || ''}
                                    harness={rowHarness}
                                    models={rowModels}
                                    refreshing={isRefreshing}
                                    refreshDisabled={Boolean(refreshingHarness)}
                                    placeholder={rowModels.length ? translate('agents.showAllModelsOrTypeTo') : translate('agents.leaveBlankForTheEngineDefault')}
                                    onOpen={refreshEfforts}
                                    onChange={nextModel => {
                                      const next = rowModels.find(m => m.id === nextModel) || effortEntry(rowModels, rowHarness, { model: nextModel })
                                      const keep = nextModel === cfg.model || effortOptionsForModel(next).some(opt => opt.value === currentEffort)
                                      const effort = keep ? cfg.effort : ''
                                      updateConfig(idx, { model: nextModel, effort, provider: '', label: '' })
                                    }}
                                    onRefresh={() => handleRefreshModels(rowHarness)}
                                    testId={`agent-model-combobox-${idx}`}
                                  />
                                </div>
                                <div className="ic-field">
                                  <EffortSlider
                                    key={JSON.stringify([rowHarness, cfg.provider, cfg.model])}
                                    id={`agent-effort-${idx}`}
                                    testId={`agent-effort-slider-${idx}`}
                                    label={translate('agents.reasoningEffort')}
                                    options={effortOpts}
                                    value={selected?.value || ''}
                                    onRefresh={refreshEfforts}
                                    onChange={effort => updateConfig(idx, { effort })}
                                  />
                                  {effortOpts.length === 1 && <span className="ic-hint">{translate('models.effortUnreported')}</span>}
                                  {!selected && (
                                    <UnlistedEffort effort={currentEffort} onReset={() => updateConfig(idx, { effort: '' })} />
                                  )}
                                </div>
                                {isCodex && (
                                  <SpeedField
                                    idx={idx}
                                    mode={normalizeSpeedMode(cfg.speedMode)}
                                    tiers={matchedModel?.speedTiers}
                                    onChange={speedMode => updateConfig(idx, { speedMode })}
                                  />
                                )}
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
                                  <label className="ic-label" htmlFor={`agent-endpoint-${idx}`}>{translate('agents.endpointUrlRequiredForCustomEndpoints')}</label>
                                  <input
                                    id={`agent-endpoint-${idx}`}
                                    className="ic-input ic-mono"
                                    value={cfg.baseUrl || ''}
                                    onChange={e => updateConfig(idx, { baseUrl: e.target.value })}
                                    placeholder="https://api.example.com/v1"
                                  />
                                </div>
                                <Checkbox checked={Boolean(cfg.customModel)}
                                  onChange={e => updateConfig(idx, { customModel: e.target.checked })}
                                  label={translate('agents.forceCustomModelIdPassthrough')} />
                              </div>
                            )}
                          </div>
                        </div>
                      )
                  })
                }
                policy={<>
                  <div className="ic-field" style={{ maxWidth: '320px' }}>
                    <label className="ic-label" htmlFor="ic-agent-approval">{translate('agents.toolApprovalPolicy')}</label>
                    <Choice id="ic-agent-approval" aria-label={translate('agents.toolApprovalPolicy')}
                      value={draft.approvalPolicy} options={CLEAN_APPROVAL_OPTIONS}
                      onChange={approvalPolicy => patchDraft({ approvalPolicy })} />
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
                </>}
              />
              </Fields>

              {!readOnly && <div className="ic-agent-detail-foot">
                <div className="ic-agent-delete-area">
                  {canDelete && (
                    <button
                      type="button"
                      className="ic-btn sm ghost ic-btn-danger-ghost"
                      onClick={() => setConfirmDeleteId(selectedAgent.id)}
                      data-testid="btn-delete-agent-trigger"
                    >
                      <Trash2 size={13} />
                      {translate('agents.deleteAgent')}
                    </button>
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
              </div>}
              </form>
            )}
          </section>
        )}
      </div>
      <ConfirmDialog
        open={canDelete && confirmDeleteId === selectedAgent.id}
        title={translate('agents.deleteAgent')}
        message={translate('agents.deleteConfirmation', { name: selectedAgent?.name })}
        busy={deleting}
        onCancel={() => setConfirmDeleteId('')}
        onConfirm={handleConfirmDelete}
        testId="confirm-delete-agent"
      />
    </div>
  )
}
