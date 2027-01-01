import React from 'react'
import ProjectAvatar from './ProjectAvatar.jsx'
import { WandSparkles } from 'lucide-react'
import { Select } from './affectui/select-clean.tsx'
import EngineLogo from './EngineLogo.jsx'
import { harnessState, statusMeta } from '../lib/harness-matrix.js'
import { AgentAvatar } from './AgentAvatar.jsx'
import { formatHarnessLabel } from '../lib/agent-avatar.js'
import { t as translate } from '../lib/i18n/index.js'
import { roleName } from '../lib/i18n/kernel.js'

// Keep the native picker on browsers without top-layer menus. A fixed panel
// inside a transformed sheet would otherwise be clipped by the sheet.
export function Choice({ options, value, onChange, size = 'lg', ...props }) {
  if (typeof HTMLElement === 'undefined' || !HTMLElement.prototype.showPopover) {
    const { id, disabled, required, placeholder, className, 'aria-label': label, 'data-testid': testId } = props
    return (
      <select id={id} aria-describedby={props['aria-describedby']} className={`ic-select ${className || ''}`} value={value} onChange={e => onChange(e.target.value)}
        disabled={disabled} required={required} aria-label={label} data-testid={testId}>
        {!options.length && <option value="">{placeholder}</option>}
        {options.map(o => (
          <option key={o.value} value={o.value} disabled={o.disabled}>{[o.label, o.description].filter(Boolean).join(' · ')}</option>
        ))}
      </select>
    )
  }
  return <Select {...props} options={options} size={size} value={value} onChange={onChange} />
}

export function EngineChoice({ engines, selectable, iconTestId, ...props }) {
  const options = engines.map(h => {
    const state = h.status ? harnessState(h) : ''
    const detail = state && state !== 'available' ? statusMeta(state).label : ''
    return {
      value: h.id,
      label: formatHarnessLabel(h.id, engines),
      description: detail,
      detail,
      icon: <EngineLogo harnessId={h.id} engine={h.engine} vendor={h.vendor} size={21} testId={`choice-engine-${h.id}`} />,
      disabled: !selectable(h, state),
    }
  })
  // A saved route can outlive the installed-engine list. Keep its name and
  // its value until the user deliberately chooses a replacement.
  if (props.value && !options.some(o => o.value === props.value)) {
    const detail = translate('controls.unlisted')
    options.unshift({
      value: props.value, label: formatHarnessLabel(props.value), description: detail, detail, disabled: true,
      icon: <EngineLogo harnessId={props.value} size={21} missing />,
    })
  }
  return <Choice {...props} iconTestId={iconTestId} options={options} />
}

export function projectOption(p) {
  return {
    value: p.id,
    label: p.displayName || p.name,
    icon: <ProjectAvatar project={p} />,
    detail: p.mode !== 'workspace' ? p.defaultBranch : '',
    description: p.displayName && p.displayName !== p.name ? p.name : '',
  }
}

export function agentOption(agent, harnesses) {
  const primary = agent.modelConfigs?.[0]
  const harness = primary?.harness || agent.harness
  const engine = harness ? formatHarnessLabel(harness, harnesses) : ''
  return {
    value: agent.id,
    label: agent.name || agent.id,
    icon: <AgentAvatar agent={agent} name={agent.name} size={23} />,
    detail: engine,
    description: [roleName(agent), engine, primary?.model || agent.model].filter(Boolean).join(' · '),
  }
}

export function AgentChoice({ agents, harnesses, auto, ...props }) {
  const options = agents.map(a => agentOption(a, harnesses))
  if (auto) options.unshift({ value: '', label: auto, icon: <WandSparkles size={16} /> })
  return <Choice {...props} options={options} />
}
