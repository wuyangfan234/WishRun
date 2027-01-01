// affectUI Pro – licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
"use client"

import { useLayoutEffect, useRef, type ComponentPropsWithoutRef, type RefObject } from 'react'

// Chat Composer (Clean) with GlassComposer.web's single line → full-width
// draft layout. The workbench keeps its native form, textarea, IME and uploads.
type Props = ComponentPropsWithoutRef<'div'> & {
  ref: RefObject<HTMLDivElement | null>
  compact: boolean
  draft: string
}

// CSS owns empty, compact-preview, manually sized and expanded drafts.
export function fitComposerDraft(field: HTMLTextAreaElement, preview = false, fixed = false) {
  field.style.height = ''
  if (preview) field.scrollTop = 0
  else if (field.value && !fixed && field.clientWidth) {
    field.style.height = Math.min(140, field.scrollHeight) + 'px'
  }
}

export function ComposerBody({ ref, className, compact, draft, children, ...props }: Props) {
  const reflow = useRef<(() => void) | null>(null)
  const filled = Boolean(draft)
  useLayoutEffect(() => {
    const box = ref.current
    if (!box) return
    if (!compact || !filled) box.removeAttribute('data-multiline')
    if (!filled) return

    const field = box.querySelector<HTMLTextAreaElement>('.ic-composer-textarea')
    const options = box.querySelector<HTMLElement>('.ic-composer-options')
    const upload = box.querySelector<HTMLElement>('[data-testid="btn-chat-upload"]')
    const actions = box.querySelector<HTMLElement>('.ic-composer-actions')
    if (!field || !actions) return

    const ruler = compact && document.createElement('canvas').getContext('2d')
    const px = (value: string) => parseFloat(value) || 0
    const inset = (style: CSSStyleDeclaration) => px(style.paddingLeft) + px(style.paddingRight)
    const measure = () => {
      if (!compact || !options || !upload || !box.clientWidth) return
      const frame = getComputedStyle(box)
      const input = getComputedStyle(field)
      // Measure against the *collapsed* layout, even after the draft has
      // grown. Using the live textarea width would oscillate at a line break.
      const room = box.clientWidth - inset(frame) - inset(input) - 2 * px(frame.columnGap)
        - options.offsetWidth - upload.offsetWidth - actions.offsetWidth
        - px(getComputedStyle(actions.parentElement!).columnGap)
      if (ruler) ruler.font = input.font || input.fontSize + ' ' + input.fontFamily
      const text = field.value
      const wide = text.includes('\n') || text.length > 256 ||
        (ruler ? ruler.measureText(text).width : text.length * px(input.fontSize)) > room - 2
      box.toggleAttribute('data-multiline', wide)
    }
    reflow.current = measure
    // Rotation, text zoom and Queue / Stop appearing beside Send all change
    // the available width. Keep a single observer for the editing session.
    const widths = new Map<Element, number>()
    let frame = 0
    const observer = new ResizeObserver(entries => {
      let changed = false
      for (const entry of entries) {
        const width = entry.contentRect.width
        if (width !== widths.get(entry.target)) changed = true
        widths.set(entry.target, width)
      }
      if (!changed) return
      // Finish the width change first. Writing height in a resize callback
      // would notify the same observer while the browser is delivering it.
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        measure()
        if (box.matches('.has-manual-height, .is-resizing, .is-expanded')) return
        if (compact && field !== document.activeElement) return
        const top = field.scrollTop
        fitComposerDraft(field)
        if (top) field.scrollTop = top
      })
    })
    observer.observe(box)
    observer.observe(actions)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      reflow.current = null
    }
  }, [compact, filled, ref])
  useLayoutEffect(() => { reflow.current?.() }, [draft, compact])

  return (
    <div {...props} ref={ref} className={className + ' ui-ccc__body'} data-filled={filled || undefined}>
      {children}
    </div>
  )
}
