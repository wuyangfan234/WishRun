import { useRef } from 'react'

// A press in a field and release outside it produces a click on their common
// ancestor, the scrim. Dismiss only if both ends were actually on the scrim.
export default function useBackdropDismiss(close) {
  const press = useRef(null)
  return {
    onPointerDownCapture(event) {
      press.current = event.isPrimary && event.button === 0 && event.target === event.currentTarget ? event.pointerId : null
    },
    onPointerUpCapture(event) {
      if (event.pointerId !== press.current || event.target !== event.currentTarget) press.current = null
    },
    onPointerCancel() { press.current = null },
    onClick(event) {
      event.stopPropagation() // A portal is still a child of its opener in the React tree.
      const outside = press.current !== null || event.detail === 0
      press.current = null
      if (outside && event.target === event.currentTarget) close?.()
    },
  }
}
