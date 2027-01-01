// Shared model dialog (a sheet on mobile): the topic picker (ModelPicker) and the agent form (ModelCombobox) both render it, so
// search, provider chips, keyboard handling and visibility management are the same.
//
// Two modes. Selecting filters the catalog, keeping presets and the current / queued model even when hidden.
// Managing lists every model and a row only toggles its visibility: `onSelect` is unreachable from there.
import { localeTag, t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { Check, Eye, EyeOff, RefreshCw, Search, X } from 'lucide-react'
import ModelProviderSelect from './ModelProviderSelect.jsx'
import { AgentAvatar } from './AgentAvatar.jsx'
import EngineLogo from './EngineLogo.jsx'
import { IconButton } from './affectui/icon-button-clean.tsx'
import { EffortMeter } from './EffortSlider.jsx'
import useBackLayer from './useBackLayer.js'
import useDialogFocus from './useDialogFocus.js'
import useBackdropDismiss from './useBackdropDismiss.js'
import { formatContextWindowLabel } from '../lib/api.js'
import { isImeComposing } from '../lib/ime.js'
import { effortOptionsForModel, flattenPickerItems, movePickerIndex } from '../lib/model-picker.js'
import { filterPickerProviders, providerChoices } from '../lib/model-providers.js'
import { hiddenModels, manageableModelGroups, selectableModelGroups } from '../lib/model-visibility.js'
import { LAYER } from '../lib/phone-nav.js'

/**
 * `getGroups(query)` returns the picker groups of model-picker.js. Items carry harness, fullModel, short, sub, tooltip,
 * providerLabel, contextWindow, isCurrent and isPending. `allowCustom` offers the typed text as a model id.
 */
export default function ModelSelectModal({
  testId,
  agent = null,
  title,
  subtitle = '',
  label,
  getGroups,
  allowCustom = false,
  notices = null,
  tail = null,
  footer = '',
  refreshing = false,
  refreshDisabled = false,
  onRefresh,
  busyId = '',
  onSelect,
  onClose,
  overlayRef,
  closing = false,
  onAnimationEnd,
}) {
  const listId = useId()
  const dialogRef = useRef(null)
  const searchRef = useRef(null)
  const optionRefs = useRef([])
  const [query, setQuery] = useState('')
  const [provider, setProvider] = useState('')
  const [managing, setManaging] = useState(false)
  const hidden = useSyncExternalStore(hiddenModels.subscribe, hiddenModels.getSnapshot)

  const typed = query.trim()
  const allGroups = useMemo(() => getGroups(''), [localeTag(), getGroups])
  // Size from the whole catalog. Filtering, hiding models and managing them
  // must not move the search field while the user is typing.
  const catalogRows = useMemo(() => {
    const rows = flattenPickerItems(allGroups)
    const providers = new Set(rows.map(item => item.providerLabel).filter(Boolean))
    return rows.length + allGroups.length + Number(providers.size > 1)
  }, [allGroups])
  const matches = useMemo(() => (typed ? getGroups(typed) : allGroups), [getGroups, typed, allGroups])
  const everything = useMemo(() => manageableModelGroups(allGroups, hidden), [allGroups, hidden])
  const listed = useMemo(
    () => (managing ? everything : selectableModelGroups(allGroups, hidden).groups),
    [managing, everything, allGroups, hidden],
  )
  const choices = useMemo(
    () => providerChoices(flattenPickerItems(listed).filter(item => item.providerLabel)),
    [listed],
  )
  const selected = choices.length > 1 && choices.some(c => c.key === provider) ? provider : ''
  const hiddenHere = flattenPickerItems(everything).filter(item => item.isHidden).length

  const inProvider = filterPickerProviders(matches, selected)
  const { groups: selectable, omitted } = selectableModelGroups(inProvider, hidden)
  const groups = managing ? manageableModelGroups(inProvider, hidden) : [...selectable]
  // An id that is discovered but hidden may still be typed in full: hiding filters lists, it does not forbid a model.
  if (!managing && allowCustom && typed && !flattenPickerItems(selectable).some(item => item.fullModel === typed || item.spellings?.includes(typed))) {
    groups.push({
      harness: 'custom-id',
      items: [{ id: `custom:${typed}`, fullModel: typed, short: translate('models.useCustomModel', { trimmedQuery: typed }), sub: typed, isCustom: true }],
    })
  }
  const items = flattenPickerItems(groups)
  const modelsListed = items.some(item => item.harness)
  // Store one key when hiding, remove earlier spellings too when showing.
  const setVisibility = (rows, hide) => hiddenModels.setHidden(rows.flatMap(item => hide ? [item.visibilityKey] : item.visibilityKeys), hide)

  const close = () => onClose?.(true)
  const finishManaging = () => {
    setManaging(false)
    searchRef.current?.focus({ preventScroll: true })
  }
  const onDismiss = managing ? finishManaging : close
  const backdrop = useBackdropDismiss(onDismiss)
  // The shared focus hook also fits the backdrop above the phone keyboard.
  useDialogFocus(dialogRef, { open: !closing, onEscape: onDismiss, cycleTab: true })
  useBackLayer(!closing, LAYER.dialog, close)
  useBackLayer(!closing && managing, LAYER.dialog, finishManaging)
  useEffect(() => { if (provider && !selected) setProvider('') }, [provider, selected])
  useEffect(() => {
    const list = dialogRef.current?.querySelector('.ic-model-picker-list')
    const current = list?.querySelector('[role="option"][aria-selected="true"]')
    if (!list) return
    // Only scroll the results. scrollIntoView would also move the page behind the dialog.
    list.scrollTop = 0
    if (current) list.scrollTop = Math.max(0, current.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom)
  }, [managing, selected, typed])

  const onKeyDown = e => {
    if (e.metaKey || e.ctrlKey) {
      e.stopPropagation()
      if (e.key === 'Enter') e.preventDefault()
      return
    }
    if (isImeComposing(e.nativeEvent)) return
    // Handled here as well as in useDialogFocus: page-level Esc handlers must not see it.
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onDismiss()
      return
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const next = movePickerIndex(optionRefs.current.indexOf(e.target), e.key === 'ArrowDown' ? 1 : -1, items.length)
      const target = optionRefs.current[next] || searchRef.current
      target?.focus()
      return
    }
    if (e.key === 'Enter' && e.target === searchRef.current) {
      e.preventDefault()
      if (managing || busyId) return
      // Nothing typed or filtered: Enter confirms the current model instead of taking whatever is listed first.
      const pick = typed || selected ? items[0] : items.find(item => item.isCurrent)
      if (pick) onSelect?.(pick)
    }
  }

  const renderRow = (item, index) => {
    const context = item.contextWindow ? formatContextWindowLabel(item.contextWindow) : ''
    const main = (
      <span className="ic-model-option-main">
        <span className="ic-model-option-name">
          {item.short}
          {item.effort && <EffortMeter options={effortOptionsForModel(item)} value={item.effort} />}
        </span>
        {item.sub && <span className="ic-model-option-sub">{item.sub}</span>}
      </span>
    )
    const badge = item.isHidden
      ? <span className="ic-badge ic-model-select-hidden" data-testid={`${testId}-hidden-badge`}>{translate('modelSelect.hidden')}</span>
      : null
    const shared = {
      type: 'button',
      ref: el => { optionRefs.current[index] = el },
      'data-model': item.fullModel || '',
      'data-harness': item.harness || '',
    }
    if (managing) {
      return (
        <button
          key={item.visibilityKey}
          {...shared}
          role="switch"
          aria-checked={!item.isHidden}
          className={`ic-model-option ic-model-select-row${item.isCurrent ? ' is-current' : ''}${item.isHidden ? ' is-hidden-model' : ''}`}
          data-testid={`${testId}-visibility`}
          title={[item.fullModel, item.isHidden ? translate('modelSelect.clickToShow') : translate('modelSelect.clickToHide')].join(' · ')}
          onClick={() => setVisibility([item], !item.isHidden)}
        >
          {main}
          {badge}
          <span className="ic-model-select-eye" aria-hidden="true">{item.isHidden ? <EyeOff size={15} /> : <Eye size={15} />}</span>
        </button>
      )
    }
    return (
      <button
        key={item.id}
        {...shared}
        role="option"
        aria-selected={Boolean(item.isCurrent)}
        className={`ic-model-option${item.isCurrent ? ' is-current' : ''}${item.isPending ? ' is-pending' : ''}`}
        data-testid={`${testId}-option`}
        data-config-id={item.id}
        data-source={item.source || undefined}
        disabled={Boolean(busyId)}
        title={item.tooltip || item.fullModel || item.short}
        onClick={() => onSelect?.(item)}
      >
        <span className="ic-model-option-check" aria-hidden="true">{item.isCurrent ? <Check size={13} /> : null}</span>
        {main}
        {badge}
        {context && busyId !== item.id && <span className="ic-model-option-ctx ic-mono">{context}</span>}
        {busyId === item.id && <span className="ic-model-option-busy">{translate('models.switching')}</span>}
      </button>
    )
  }

  let index = -1
  const noMatch = typed
    ? `${translate('models.noModelsMatch')}${typed}${translate('models.noMatchesEnd')}`
    : translate(allowCustom ? 'models.noModelsDiscoveredEnterAnId' : 'models.noMatchingModels')
  return createPortal(
    <div
      ref={overlayRef}
      className={`ic-backdrop ic-model-select-backdrop${closing ? ' is-closing' : ''}`}
      data-testid={`${testId}-backdrop`}
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      {...backdrop}
    >
      <div
        ref={dialogRef}
        className={`ic-modal ic-model-select${closing ? ' is-closing' : ''}`}
        style={{ '--model-catalog-rows': catalogRows }}
        role="dialog"
        aria-modal="true"
        aria-label={managing ? translate('modelSelect.manageDialogTitle') : label || title}
        tabIndex={-1}
        data-testid={testId}
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
        onKeyDown={onKeyDown}
      >
        <div className="ic-modal-head">
          {agent && !managing && (
            <span className="ic-model-owner" aria-hidden="true"><AgentAvatar agent={agent} size={34} /></span>
          )}
          <div className="ic-model-picker-title">
            <strong>{managing ? translate('modelSelect.manageDialogTitle') : title}</strong>
            {managing
              ? <span className="ic-hint" data-testid={`${testId}-hidden-count`}>{translate('modelSelect.hiddenHere', { count: hiddenHere })}</span>
              : subtitle && <span className="ic-hint">{subtitle}</span>}
          </div>
          {onRefresh && (
            <IconButton
              className="ic-model-head-action"
              disabled={refreshing || refreshDisabled}
              onClick={() => onRefresh()}
              label={translate('models.refreshModels')}
              title={translate('models.refreshModelsForInstalledEngines')}
              data-testid={`${testId}-refresh`}
              icon={<RefreshCw size={16} className={refreshing ? 'ic-spin' : ''} />}
            />
          )}
          <IconButton
            className="ic-model-head-action"
            onClick={onDismiss}
            label={managing ? translate('modelSelect.done') : translate('common.close')}
            title={managing ? translate('modelSelect.done') : translate('models.closeEsc')}
            data-testid={`${testId}-close`}
            icon={managing ? <Check size={16} /> : <X size={16} />}
          />
        </div>
        <div className="ic-modal-body">
          <div className="ic-model-filters">
            <div className="ic-model-picker-search">
              <label htmlFor={listId + '-search'}><Search size={15} aria-hidden="true" /></label>
              <input
                ref={searchRef}
                id={listId + '-search'}
                type="search"
                data-autofocus
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder={translate(allowCustom ? 'modelSelect.searchOrEnterId' : 'models.searchModelsOrEngines')}
                aria-label={translate('models.searchModels')}
                aria-controls={listId}
                spellCheck={false}
                autoComplete="off"
                data-testid={`${testId}-search`}
              />
              {query && (
                <IconButton
                  className="ic-model-clear-action"
                  label={translate('models.clearSearch')}
                  data-testid={`${testId}-clear-search`}
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => {
                    setQuery('')
                    searchRef.current?.focus({ preventScroll: true })
                  }}
                  icon={<X size={13} />}
                />
              )}
            </div>
            <button
              type="button"
              className={`ic-chip-btn ic-model-select-manage${managing ? ' active' : ''}`}
              aria-pressed={managing}
              title={managing ? translate('modelSelect.done') : translate('modelSelect.manageTitle', { count: hiddenHere })}
              onClick={managing ? finishManaging : () => setManaging(true)}
              data-testid={`${testId}-manage`}
            >
              {managing ? <Check size={14} aria-hidden="true" /> : <EyeOff size={14} aria-hidden="true" />}
              <span>{managing ? translate('modelSelect.done') : translate('modelSelect.manage')}</span>
              {!managing && hiddenHere > 0 && <span className="ic-model-select-count" data-testid={`${testId}-hidden-count`}>{hiddenHere}</span>}
            </button>
          </div>
          <ModelProviderSelect choices={choices} value={selected} testId={`${testId}-provider`} onChange={setProvider} />
          {managing && (
            <div className="ic-model-select-bulk" data-testid={`${testId}-bulk`}>
              <button type="button" className="ic-btn sm" disabled={!items.some(item => item.isHidden)} onClick={() => setVisibility(items, false)} data-testid={`${testId}-show-listed`}>
                {translate('modelSelect.showListed')}
              </button>
              <button type="button" className="ic-btn sm" disabled={!items.some(item => !item.isHidden)} onClick={() => setVisibility(items, true)} data-testid={`${testId}-hide-listed`}>
                {translate('modelSelect.hideListed')}
              </button>
              <button type="button" className="ic-btn sm ghost" disabled={!hidden.size} onClick={() => hiddenModels.clear()} title={translate('modelSelect.restoreAllTitle')} data-testid={`${testId}-restore-all`}>
                {translate('modelSelect.restoreAll', { count: hidden.size })}
              </button>
            </div>
          )}
          <div className="ic-model-picker-list">
            {notices}
            <div id={listId} className="ic-model-select-groups" role={managing ? 'group' : 'listbox'} aria-label={translate('models.modelSettings')}>
              {groups.map(group => (
                <div key={group.harness} className="ic-model-picker-group" role="group" aria-label={group.label} data-testid={`${testId}-group`}>
                  {group.label && (
                    <div className="ic-model-picker-group-label">
                      {group.harness && (
                        <span className="ic-model-engine" aria-hidden="true">
                          <EngineLogo harnessId={group.harness} name={group.label} size={21} testId="model-group-logo" />
                        </span>
                      )}
                      <span>{group.label}</span>
                      {group.state && <span className={`ic-engine-dot is-${group.state}`} aria-hidden="true" />}
                      <span className="ic-model-picker-group-count">{group.items.length}</span>
                    </div>
                  )}
                  {group.items.map(item => {
                    index += 1
                    return renderRow(item, index)
                  })}
                </div>
              ))}
            </div>
            {!managing && omitted > 0 && (typed || !modelsListed) ? (
              <div className="ic-model-select-omitted" role="status" data-testid={`${testId}-omitted`}>
                <span>{translate(typed ? 'modelSelect.hiddenMatches' : 'modelSelect.allHidden', { count: omitted })}</span>
                <button type="button" className="ic-btn sm" onClick={() => {
                  setManaging(true)
                  searchRef.current?.focus?.() // this button is about to go away
                }} data-testid={`${testId}-omitted-manage`}>
                  {translate('modelSelect.manageHidden')}
                </button>
              </div>
            ) : !modelsListed && !(allowCustom && typed && !managing) && (
              <div className="ic-model-picker-empty" role="status">{noMatch}</div>
            )}
            {!managing && !selected && !typed && tail}
          </div>
        </div>
        {(managing || footer) && (
          <div className="ic-model-picker-foot ic-hint">{managing ? translate('modelSelect.manageHint') : footer}</div>
        )}
      </div>
    </div>,
    document.body,
  )
}
