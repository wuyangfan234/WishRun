import { localeTag, t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useMemo } from 'react'
import { AlertTriangle } from 'lucide-react'
import ModelSelectModal from './ModelSelectModal.jsx'
import { formatHarnessLabel } from '../lib/agent-avatar.js'
import { buildModelPickerGroups, catalogMissingHarnesses } from '../lib/model-picker.js'

function describeItem(item) {
  return {
    ...item,
    sub: [
      `${item.effortLabel} · ${item.index < 0 && !item.effort ? item.providerLabel : item.role}`,
      item.pendingEffortLabel && ` → ${item.pendingEffortLabel}`,
      item.displayName && ` · ${item.displayName}`,
      item.isPending && translate('models.nextTurn'),
      item.otherEngine && translate('models.changeEngine'),
    ].filter(Boolean).join(''),
    tooltip: [
      item.fullModel || translate('models.engineDefaultModel'),
      item.label,
      item.configuredEffortLabel && `${item.role}${translate('common.detail', { detail: item.configuredEffortLabel })}`,
      item.otherEngine && translate('models.changingEnginesStartsANewSession'),
    ].filter(Boolean).join(' · '),
  }
}

/**
 * #68 Topic model picker, opened from the composer capsule: Chief preset routes plus all discovered models from
 * installed local CLIs, in the shared centred dialog.
 */
export default function ModelPicker({
  agent,
  activeConfigId,
  pendingConfigId = '',
  harnesses = [],
  catalogModels = [],
  refreshing = false,
  onRefresh,
  running = false,
  unsupported = null,
  busyId = '',
  onSelect,
  onClose,
  overlayRef,
  closing = false,
  onAnimationEnd,
}) {
  const getGroups = useCallback(
    query => buildModelPickerGroups({ agent, activeConfigId, pendingConfigId, harnesses, catalogModels, query })
      .map(group => ({ ...group, items: group.items.map(describeItem) })),
    [localeTag(), agent, activeConfigId, pendingConfigId, harnesses, catalogModels],
  )
  const missingHarnesses = useMemo(() => catalogMissingHarnesses(harnesses), [harnesses])
  return (
    <ModelSelectModal
      testId="model-picker"
      agent={agent}
      title={translate('models.changeModel')}
      subtitle={translate('models.thisTopicOnly')}
      label={translate('models.changeModelForThisTopic')}
      getGroups={getGroups}
      footer={translate('models.appliesFromTheNextMessageFallback')}
      refreshing={refreshing}
      onRefresh={onRefresh}
      busyId={busyId}
      onSelect={onSelect}
      onClose={onClose}
      overlayRef={overlayRef}
      closing={closing}
      onAnimationEnd={onAnimationEnd}
      notices={(
        <>
          {running && (
            <div className="ic-model-picker-note is-info" role="status" data-testid="model-picker-running-hint">
              {translate('models.theLeadIsRunningChangesApply')}
            </div>
          )}
          {unsupported && (
            <div className="ic-model-picker-note is-warn" role="status" data-testid="model-picker-unsupported">
              <AlertTriangle size={13} aria-hidden="true" />
              <span>{translate('models.modelSettingsDidNotTakeEffect')}{unsupported.reason ? translate('common.detail', { detail: unsupported.reason }) : translate('models.switchingUnsupportedUsingEngineDefault')}</span>
            </div>
          )}
        </>
      )}
      tail={missingHarnesses.length > 0 && (
        <div className="ic-model-picker-missing" data-testid="model-picker-missing">
          {translate('models.notInstalled')}{missingHarnesses.map(h => formatHarnessLabel(h.id, harnesses)).join(' · ')}
        </div>
      )}
    />
  )
}
