import React from 'react'
import { localeTag } from '../lib/i18n/index.js'
import { NumberInput } from './affectui/number-input-clean.tsx'

const INTEGER_FORMAT = { useGrouping: false }
const DECIMAL_FORMAT = { useGrouping: false, maximumFractionDigits: 12 }

export default function NumberField({
  id, value, onChange, min, max, unit, label, testId, disabled, required,
  // Settings drafts are strings. Schedules and notification rules store numbers
  // and compare the draft with its initial value to decide whether to warn.
  size, placeholder, allowEmpty = false, step = 1, decimal = false, asNumber = false,
}) {
  return (
    <NumberInput
      id={id}
      live={decimal ? 'decimal' : 'integer'}
      size={size}
      placeholder={placeholder}
      step={step}
      allowEmpty={allowEmpty}
      disabled={disabled}
      required={required}
      min={min}
      max={max}
      unit={unit}
      locale={localeTag()}
      formatOptions={decimal ? DECIMAL_FORMAT : INTEGER_FORMAT}
      value={value === '' || value == null ? null : Number(value)}
      onValueChange={v => onChange?.(v == null ? '' : asNumber ? v : String(v))}
      aria-label={label}
      data-testid={testId}
    />
  )
}
