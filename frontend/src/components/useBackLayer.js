import { useEffect, useRef } from 'react'
import { phoneLayers } from '../lib/phone-nav.js'

/**
 * While `open`, the phone's back key calls `close` before anything below this layer (#423, `rank` from LAYER in
 * lib/phone-nav.js). Every way of closing works the same: once `open` is false the layer is gone.
 */
export default function useBackLayer(open, rank, close) {
  const closeRef = useRef(close)
  closeRef.current = close
  const isOpen = Boolean(open)
  useEffect(() => (isOpen ? phoneLayers.open(rank, () => closeRef.current()) : undefined), [isOpen, rank])
}
