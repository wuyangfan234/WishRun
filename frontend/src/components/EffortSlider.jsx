import React, { useLayoutEffect, useRef, useState } from 'react'
import { t as translate } from '../lib/i18n/index.js'
import { INSET, keyLevel, levelAt, levelPosition, pointerPosition } from '../lib/effort-slider.js'
import { EffortSegments } from './affectui/model-picker-clean.tsx'
import { mountEffortDrawing } from '../lib/effort-drawing.js'

// Only hints are localized. The visible levels match the active engine's IDs.
const effortGuides = new Map([
  ['', 'models.guideDefault'], ['off', 'models.guideOff'], ['none', 'models.guideOff'],
  ['minimal', 'models.guideMinimal'], ['low', 'models.guideLow'], ['medium', 'models.guideMedium'],
  ['high', 'models.guideHigh'], ['xhigh', 'models.guideExtra'], ['max', 'models.guideMax'],
  ['ultra', 'models.guideMax'], ['persistent', 'models.guidePersistent'],
])

export function EffortMeter({ options, value }) {
  const rank = options.findIndex(option => option.value === value)
  if (options.length < 2 || rank < 0) return null
  const total = Math.min(6, options.length - 1)
  const active = Math.ceil(rank * total / (options.length - 1))
  return (
    <span className="ic-effort-meter" aria-hidden="true">
      {Array.from({ length: total }, (_, i) => (
        <i key={i} className={i < active ? 'is-on' : ''} style={{ '--height': (4 + i * 8 / Math.max(total - 1, 1)) + 'px' }} />
      ))}
    </span>
  )
}

export function UnlistedEffort({ effort, onReset, disabled = false }) {
  return (
    <div className="ic-hint">
      {translate('agents.unlistedEffort', { effort })}
      <button type="button" className="ic-btn ghost sm" disabled={disabled} onClick={onReset}>
        {translate('agents.resetEffort')}
      </button>
    </div>
  )
}

// Crossfade a fixed soft shadow and sharp glyphs. Only opacity changes, staggered left to right.
function LevelName({ text }) {
  const [pair, setPair] = useState([null, text])
  if (pair[1] !== text) setPair([pair[1], text])
  return (
    <span className="ic-effort-name" aria-hidden="true" title={text}>
      {pair.map((name, layer) => name && (
        <span key={name} className={layer ? 'is-current' : 'is-old'}>
          {pair[0] ? Array.from(name).map((letter, i) => (
            <span key={i} data-letter={letter} style={{ '--lag': `${32 * i / name.length}ms` }}>{letter}</span>
          )) : name}
        </span>
      ))}
    </span>
  )
}

export default function EffortSlider({ id, testId, label, options, value, onChange, onRefresh, onCommit, disabled = false }) {
  // Forms update locally on every step. The composer changes a live topic, so it only
  // commits on release (or a key press), keeping the preview until the reply arrives.
  const [preview, setPreview] = useState(null)
  const last = options.length - 1
  const selected = options.findIndex(option => option.value === (preview ?? value))
  const index = Math.max(0, selected)
  const guide = onCommit && selected >= 0 && effortGuides.get(options[index].value)
  const text = options[index].optionText
  const track = useRef(null)
  const drawing = useRef(null)
  const drag = useRef(null)
  const current = useRef(index)
  const levels = JSON.stringify(options.map(option => option.value))

  useLayoutEffect(() => {
    setPreview(null)
    current.current = index
    if (!last) return
    drawing.current = mountEffortDrawing(track.current, levelPosition(index, last))
    return () => {
      drawing.current.dispose()
      drawing.current = null
      drag.current = null
    }
  }, [levels])

  function cancelPreview() {
    drag.current = null
    setPreview(null)
    const saved = Math.max(0, options.findIndex(option => option.value === value))
    drawing.current?.move(levelPosition(saved, last), false)
  }

  useLayoutEffect(() => {
    if (onCommit && drag.current) cancelPreview()
  }, [value, disabled])

  // A parent reset or catalog update must never launch a user burst.
  useLayoutEffect(() => {
    if (current.current === index) return
    current.current = index
    drawing.current?.move(levelPosition(index, last), false)
  }, [index, last])

  function choose(next, position = levelPosition(next, last)) {
    drawing.current?.move(next === last ? 1 : position)
    if (current.current === next) return
    current.current = next
    if (onCommit) setPreview(options[next].value)
    else onChange(options[next].value)
  }

  async function commit() {
    if (!onCommit) return
    const next = options[current.current].value
    try {
      if (next !== value) await onCommit(next)
    } finally {
      setPreview(null)
    }
  }

  function follow(event) {
    if (event.pointerId !== drag.current?.id) return
    const { left, width } = drag.current
    const position = pointerPosition(event.clientX - left, width)
    choose(levelAt(position, last), position)
  }

  function release(event, cancelled = false) {
    if (event.pointerId !== drag.current?.id) return
    if (onCommit && (cancelled || disabled)) return cancelPreview()
    drag.current = null
    choose(current.current)
    void commit()
  }

  return (
    <>
      <div className="ic-label-row">
        <label className="ic-label" id={`${id}-label`} htmlFor={id} onClick={() => track.current.focus()}>{label}</label>
        {last > 0 && guide && (
          <span className="ic-effort-guide" key={guide} id={`${id}-guide`}>{translate(guide)}</span>
        )}
        {last > 0 && <LevelName text={selected < 0 ? value : text} />}
        {last > 0 && <EffortMeter options={options} value={options[index].value} />}
      </div>
      <div
        ref={track}
        className="ic-effort-slider"
        id={id}
        data-testid={testId}
        data-value={options[index].value}
        role="slider"
        tabIndex={0}
        aria-labelledby={`${id}-label`}
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={index}
        aria-valuetext={selected < 0 ? value : text}
        aria-describedby={last > 0 && guide ? `${id}-guide` : undefined}
        aria-disabled={disabled || !last}
        onFocus={onRefresh}
        onKeyDown={event => {
          const next = keyLevel(event.key, current.current, last)
          if (next === null) return
          event.preventDefault()
          if (!last || disabled || drag.current || next === current.current) return
          choose(next)
          void commit()
        }}
        onPointerDown={event => {
          onRefresh?.()
          if (!last || disabled || drag.current || event.button !== 0) return
          const el = event.currentTarget
          el.setPointerCapture(event.pointerId)
          const { left, width } = el.querySelector('canvas').getBoundingClientRect()
          drag.current = { id: event.pointerId, left, width }
          follow(event)
        }}
        onPointerMove={follow}
        onPointerUp={event => { follow(event); release(event) }}
        onPointerCancel={event => release(event, true)}
        onLostPointerCapture={event => release(event, true)}
      >
        {last > 0 ? (
          <>
            <span className="ic-effort-rail" aria-hidden="true" style={{ marginInline: INSET, '--progress': levelPosition(index, last) }}>
              {options.map((option, i) => (
                <span key={option.value} data-level={option.value} title={option.optionText} className={i <= index ? 'is-passed' : ''} />
              ))}
            </span>
            <canvas aria-hidden="true" />
          </>
        ) : <span className="ic-effort-single" data-level={options[index].value} title={text}>{options[index].value || 'default'}</span>}
      </div>
      {last > 0 && (
        <EffortSegments label={label} options={options} index={selected} disabled={disabled}
          onSelect={i => {
            if (drag.current || disabled) return
            track.current.focus({ preventScroll: true })
            if (selected === -1 && !onCommit && i === 0) onChange(options[i].value)
            else {
              choose(i)
              void commit()
            }
          }} />
      )}
    </>
  )
}
