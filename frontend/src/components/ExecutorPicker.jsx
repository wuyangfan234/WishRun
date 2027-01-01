import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Search, UsersRound } from 'lucide-react'
import { t as translate } from '../lib/i18n/index.js'
import { roleName } from '../lib/i18n/kernel.js'
import { imeGuardProps, isImeComposing } from '../lib/ime.js'
import { formatHarnessLabel } from '../lib/agent-avatar.js'
import { LAYER } from '../lib/phone-nav.js'
import { AgentAvatar } from './AgentAvatar.jsx'
import useBackLayer from './useBackLayer.js'

// Use the browser top layer so the split pane and expanded phone composer cannot
// clip a long team. Older browsers keep the native form control.
const enhanced = typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype

function useAnchoredMenu(anchor, panel) {
  useLayoutEffect(() => {
    const trigger = anchor.current
    const el = panel.current
    const viewport = window.visualViewport
    const place = () => {
      const rect = trigger.getBoundingClientRect()
      const left = viewport?.offsetLeft || 0
      const top = viewport?.offsetTop || 0
      const width = viewport?.width || window.innerWidth
      const height = viewport?.height || window.innerHeight
      // A virtual keyboard can pan the visual viewport away from the
      // composer. Clamp the anchor to the visible part before choosing a side.
      const end = top + height
      const anchorTop = Math.min(rect.top, end - 2)
      const anchorBottom = Math.max(rect.bottom, top + 2)
      const above = anchorTop - top - 16
      const below = end - anchorBottom - 16
      const up = above >= Math.min(360, below)
      const size = Math.min(328, width - 20)
      const available = Math.min(404, up ? above : below)
      el.dataset.side = up ? 'above' : 'below'
      el.toggleAttribute('data-compact', available < 238)
      Object.assign(el.style, {
        width: size + 'px',
        maxHeight: available + 'px',
        left: Math.max(left + 10, Math.min(rect.left, left + width - size - 10)) + 'px',
        top: up ? 'auto' : anchorBottom + 7 + 'px',
        bottom: up ? window.innerHeight - anchorTop + 7 + 'px' : 'auto',
      })
    }
    place()
    el.showPopover()
    const observer = new ResizeObserver(place)
    observer.observe(trigger)
    observer.observe(trigger.closest('.ic-composer-box'))
    viewport?.addEventListener('resize', place)
    viewport?.addEventListener('scroll', place)
    window.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      viewport?.removeEventListener('resize', place)
      viewport?.removeEventListener('scroll', place)
      window.removeEventListener('resize', place)
      if (el.matches(':popover-open')) el.hidePopover()
    }
  }, [anchor, panel])
}

function ExecutorMenu({ id, trigger, value, options, onPick, dismiss, phone }) {
  const panel = useRef(null)
  const list = useRef(null)
  const search = useRef(null)
  const [filter, setFilter] = useState('')
  const [highlight, setHighlight] = useState(value)
  const searchable = options.length > 6
  const query = filter.trim().toLowerCase()
  const results = options.filter(row => !query || (row.label + ' ' + row.detail).toLowerCase().includes(query))
  const enabled = results.filter(row => !row.disabled)
  const active = enabled.find(row => row.id === highlight) || enabled[0]
  const activeId = active ? id + '-option-' + results.indexOf(active) : undefined
  const label = translate('workbench.executorPick')

  useAnchoredMenu(trigger, panel)
  useBackLayer(phone, LAYER.dialog, () => dismiss(true))
  useLayoutEffect(() => {
    const focus = !phone && search.current ? search.current : list.current
    focus.focus({ preventScroll: true })
  }, [phone, searchable])
  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' })
  }, [activeId, query])
  useEffect(() => {
    const outside = event => {
      if (!panel.current?.contains(event.target) && !trigger.current?.contains(event.target)) dismiss(false)
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside)
    }
  }, [dismiss, trigger])

  function pick(row) {
    if (!row || row.disabled) return
    dismiss(true)
    if (row.id !== value) onPick(row.id)
  }

  function navigate(event) {
    if (isImeComposing(event) || event.metaKey || event.ctrlKey || event.altKey) return
    const typing = event.target === search.current
    const index = enabled.indexOf(active)
    const { key } = event
    if (key === 'Escape') dismiss(true)
    else if (key === 'Enter' || (!typing && key === ' ')) pick(active)
    else if (key === 'ArrowDown' || key === 'ArrowUp') {
      const delta = key === 'ArrowDown' ? 1 : -1
      if (enabled.length) setHighlight(enabled[(index + delta + enabled.length) % enabled.length].id)
    } else if (!typing && (key === 'Home' || key === 'End')) {
      setHighlight(key === 'Home' ? enabled[0]?.id : enabled.at(-1)?.id)
    } else return
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <div ref={panel} popover="manual" id={id} className="ic-executor-menu" role="dialog"
      aria-label={label} data-testid="executor-menu">
      <div className="ic-executor-heading">
        <UsersRound size={15} aria-hidden="true" />
        <strong>{label}</strong>
        <span>{options.length}</span>
      </div>
      {searchable && (
        <label className="ic-executor-search">
          <Search size={15} aria-hidden="true" />
          <input ref={search} role="combobox" autoComplete="off" aria-expanded="true" {...imeGuardProps(navigate)}
            aria-autocomplete="list" aria-controls={id + '-list'} aria-activedescendant={activeId}
            value={filter} onChange={event => { setFilter(event.target.value); setHighlight(null) }}
            placeholder={translate('workbench.executorSearch')} aria-label={translate('workbench.executorSearch')} />
        </label>
      )}
      <div ref={list} className="ic-executor-list" role="listbox" id={id + '-list'}
        tabIndex={0} aria-label={label} aria-activedescendant={activeId} onKeyDown={navigate}>
        {results.map((row, index) => (
          <div key={row.id} id={id + '-option-' + index} role="option" aria-selected={value === row.id}
            aria-disabled={row.disabled || undefined} className="ic-executor-option"
            data-highlighted={row === active || undefined} data-value={row.id}
            onMouseDown={event => event.preventDefault()}
            onPointerMove={event => {
              if (!row.disabled && event.pointerType === 'mouse' && row !== active) setHighlight(row.id)
            }}
            onClick={() => pick(row)}>
            <span aria-hidden="true"><AgentAvatar agent={row.agent} name={row.label} size={34} /></span>
            <span className="ic-executor-identity">
              <strong title={row.label}>{row.label}</strong>
              <span title={row.detail}>{row.detail}</span>
            </span>
            {row.id === value && <Check size={16} aria-hidden="true" />}
          </div>
        ))}
      </div>
      {!results.length && <div role="status" className="ic-hint">{translate('workbench.executorEmpty')}</div>}
      <p>{translate('workbench.executorNotice')}</p>
    </div>
  )
}

function describe(agent, lead) {
  const role = lead ? translate('workbench.executorLead') : roleName(agent)
  const primary = agent?.modelConfigs?.[0]
  const model = lead ? lead.model : primary?.model || agent?.model
  const harness = lead?.harness || primary?.harness || agent?.harness
  return [role, formatHarnessLabel(harness), model].filter(Boolean).join(' · ')
}

export default function ExecutorPicker({
  value, label, chief, chiefName, leadModel, leadHarness, agents, disabled, phone, visible, onOpen, onPick, children,
}) {
  const trigger = useRef(null)
  const id = useId()
  const [open, setOpen] = useState(false)
  const selected = value ? agents.find(agent => agent.id === value) : chief
  const Tag = enhanced ? 'button' : 'span'
  const dismiss = useCallback(restore => {
    setOpen(false)
    if (restore) trigger.current?.focus({ preventScroll: true })
  }, [])
  useEffect(() => {
    if (disabled || !visible) setOpen(false)
  }, [disabled, visible])
  function show() {
    if (!visible || disabled || open) return
    onOpen()
    setOpen(true)
  }
  const options = open ? [
    { id: '', label: chiefName, agent: chief, detail: describe(chief, { model: leadModel, harness: leadHarness }) },
    ...(value && !selected ? [{ id: value, label, disabled: true, detail: translate('workbench.executorUnavailable') }] : []),
    ...agents.map(agent => ({ id: agent.id, label: agent.name, agent, detail: describe(agent) })),
  ] : []

  return (
    <div className={`ic-executor-picker${value ? ' is-set' : ''}`}>
      <Tag ref={trigger} className="ic-composer-capsule ic-executor-trigger"
        title={translate('workbench.executorNotice')}
        {...(enhanced ? {
          type: 'button', disabled, 'aria-haspopup': 'dialog', 'aria-expanded': open, 'aria-controls': open ? id : undefined,
          'aria-label': translate('workbench.executorSelected', { name: label }), 'data-testid': 'executor-trigger',
          onClick: () => open ? dismiss(true) : show(),
          onKeyDown: event => {
            if (event.key === 'Escape' && open) { event.stopPropagation(); dismiss(true) }
            if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); show() }
          },
        } : {})}>
        <AgentAvatar agent={selected} name={label} size={20} />
        <span className="ic-badge-ellipsis">{label}</span>
        <ChevronDown size={11} aria-hidden="true" />
      </Tag>
      {React.cloneElement(children, { hidden: enhanced, name: 'executorAgentId' })}
      {open && visible && !disabled && (
        <ExecutorMenu id={id} value={value} options={options} trigger={trigger} phone={phone}
          dismiss={dismiss} onPick={onPick} />
      )}
    </div>
  )
}
