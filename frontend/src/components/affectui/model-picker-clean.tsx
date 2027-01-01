// affectUI Pro – licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
"use client"

import { useLayoutEffect, useRef } from 'react'

// The segmented effort control from Model Picker (Clean). WishRun supplies
// the exact route's levels, which can wrap or change at runtime.
type Level = { value: string; optionText: string }
type EffortSegmentsProps = {
  label: string
  options: Level[]
  index: number
  disabled?: boolean
  onSelect: (index: number) => void
}

export function EffortSegments({ label, options, index, disabled, onSelect }: EffortSegmentsProps) {
  const segRef = useRef<HTMLDivElement>(null)
  const ids = JSON.stringify(options.map(option => option.value))
  const align = () => {
    const row = segRef.current
    const indicator = row?.querySelector<HTMLElement>('.ui-mdpc__thumb')
    const button = row?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')
    if (!button?.offsetWidth || !indicator) return
    indicator.style.transform = `translate(${button.offsetLeft}px, ${button.offsetTop}px)`
    indicator.style.width = button.offsetWidth + 'px'
    indicator.style.height = button.offsetHeight + 'px'
  }
  useLayoutEffect(() => {
    const row = segRef.current
    if (!row) return
    const labels = [...row.querySelectorAll<HTMLElement>('button > span')]
    const measure = () => {
      if (!row.clientWidth) return
      // Keep medium/persistent legible and balance e.g. eight choices into
      // 4+4 instead of 7+1. The natural label size includes font scaling.
      const style = getComputedStyle(row)
      const gap = parseFloat(style.columnGap) || 0
      const room = row.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      const min = Math.max(44, ...labels.map(label => label.offsetWidth + 8))
      const capacity = Math.max(1, Math.floor((room + gap) / (min + gap)))
      const rows = Math.ceil(labels.length / capacity)
      row.style.setProperty('--effort-columns', String(Math.ceil(labels.length / rows)))
      align()
    }
    measure()
    // One frame later: the bold label of a new choice can change the number of
    // columns, and with it the height of the row this observer is watching.
    let frame = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(measure)
    })
    observer.observe(row)
    for (const label of labels) observer.observe(label)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [ids])
  useLayoutEffect(align, [index])

  return (
    <div ref={segRef} className="ic-effort-steps ui-mdpc__segmented" role="group" aria-label={label}>
      <span className="ui-mdpc__thumb" aria-hidden="true" hidden={index < 0} />
      {options.map(({ value, optionText }, i) => (
        <button key={value} type="button" title={optionText} data-effort={value} disabled={disabled}
          aria-pressed={i === index} onClick={() => onSelect(i)}>
          <span>{value || 'default'}</span>
        </button>
      ))}
    </div>
  )
}
