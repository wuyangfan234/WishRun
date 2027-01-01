import { useLayoutEffect, useRef } from 'react'
import { isReducedMotion } from '../lib/motion.js'

// Give the selected button a moving background without moving the text or hit
// areas. Measure both siblings after layout so scrolling and resizing are free.
export function useSelectionGlide(value) {
  const surface = useRef(null)
  const previous = useRef(null)
  useLayoutEffect(() => {
    const ink = surface.current
    const button = ink?.parentElement
    const from = previous.current
    previous.current = button
    if (!from?.isConnected || !button || from === button || from.offsetParent !== button.offsetParent
      || !button.offsetWidth || !from.offsetWidth || isReducedMotion() || !ink.animate) return
    const x = from.offsetLeft - button.offsetLeft
    const y = from.offsetTop - button.offsetTop
    const animation = ink.animate([
      { transform: `translate(${x}px, ${y}px) scale(${from.offsetWidth / button.offsetWidth}, ${from.offsetHeight / button.offsetHeight})` },
      { transform: 'none' },
    ], { duration: 210, easing: 'cubic-bezier(.22, 1, .36, 1)' })
    return () => animation.cancel()
  }, [value])
  return surface
}
