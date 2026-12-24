import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { SEND_CONFIRM_MS, unsettledSends } from '../lib/local-sends.js'

const NO_SENDS = []

/**
 * #349 The messages this tab has sent and the snapshot does not show yet.
 * `refresh` (one full snapshot) is only called for the open topic, when an echo outlives its wait.
 */
export default function useLocalSends({ topics, snapshotAt, topicId, refresh }) {
  const [held, setHeld] = useState(NO_SENDS)
  // Read by handlers: two presses within one frame must see each other.
  const sendsRef = useRef(held)
  const updateSends = useCallback(change => {
    sendsRef.current = change(sendsRef.current)
    setHeld(sendsRef.current)
  }, [])

  const sends = useMemo(() => unsettledSends(held, topics, snapshotAt), [held, topics, snapshotAt])
  useLayoutEffect(() => {
    if (sends !== held) updateSends(list => unsettledSends(list, topics, snapshotAt))
  }, [sends, held, topics, snapshotAt, updateSends])

  const waits = sends.filter(s => s.topicId === topicId).map(s => s.confirmAt)
  const confirmAt = waits.length ? Math.min(...waits) : 0
  useEffect(() => {
    if (!confirmAt) return undefined
    let closed = false
    let wait = SEND_CONFIRM_MS
    const confirm = async () => {
      await refresh?.()
      // Still here: the refresh failed or the request itself is stuck. Ask again, ever more rarely.
      wait *= 2
      if (!closed) timer = setTimeout(confirm, wait)
    }
    let timer = setTimeout(confirm, Math.max(0, confirmAt - performance.now()))
    return () => {
      closed = true
      clearTimeout(timer)
    }
  }, [confirmAt, topicId, refresh])

  return { sends, sendsRef, updateSends }
}
