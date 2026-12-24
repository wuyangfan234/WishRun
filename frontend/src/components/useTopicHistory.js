import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { rpc } from '../lib/api.js'
import {
  HISTORY_PAGE_SIZE, NO_MESSAGES, advanceHistory, applyPage, beginLoad, emptyHistory, failLoad, historySummary,
  olderPageRequest,
} from '../lib/topic-history.js'

/**
 * #297 Earlier messages of the open topic, a page per click.
 * The snapshot window (`topic.messages`, newest 40) stays the light default; `loadOlder` pages backwards through
 * the existing `list-topic-messages` RPC with `beforeSeq` = the earliest message on screen. Loaded pages belong
 * to the open topic only and are dropped when another topic is opened.
 *
 * `onBeforePrepend` runs right before a page is put on screen, so the caller can note the scroll geometry.
 */
export default function useTopicHistory(topic, { onBeforePrepend } = {}) {
  const topicId = topic?.id || ''
  const windowMessages = Array.isArray(topic?.messages) ? topic.messages : NO_MESSAGES
  const omitted = Number(topic?.messagesOmitted || 0)
  const incoming = topic?.messagesWindow === 'full' ? topic.arriving || 0 : 0
  const [hist, setHist] = useState(emptyHistory)
  const summary = useMemo(
    () => historySummary(hist, topicId, windowMessages, omitted, incoming),
    [hist, topicId, windowMessages, omitted, incoming],
  )

  // Follow the snapshot: reset on a topic switch, keep messages that slide out of the window once expanded.
  useEffect(() => {
    setHist(prev => advanceHistory(prev, topicId, windowMessages, omitted))
  }, [topicId, windowMessages, omitted])

  const openTopic = useRef(topicId)
  const inflight = useRef(0)
  const tokens = useRef(0)
  // Leaving a topic abandons its request: the answer is ignored and the topic can be paged afresh on return.
  useLayoutEffect(() => {
    openTopic.current = topicId
    inflight.current = 0
  }, [topicId])

  const loadOlder = useCallback(async () => {
    const request = olderPageRequest(topicId, summary.messages, HISTORY_PAGE_SIZE)
    if (!request || !summary.hasMore || summary.loading) return
    const token = ++tokens.current
    inflight.current = token
    // The reader moved to another topic, or this request was superseded.
    const stale = () => openTopic.current !== topicId || inflight.current !== token
    setHist(prev => beginLoad(prev, { topicId, token, window: windowMessages, omitted }))
    try {
      const res = await rpc('list-topic-messages', request)
      if (stale()) return
      onBeforePrepend?.()
      setHist(prev => applyPage(prev, { topicId, token, messages: res?.messages, limit: request.limit }))
    } catch (err) {
      if (stale()) return
      setHist(prev => failLoad(prev, { topicId, token, error: err?.message || String(err) }))
    } finally {
      if (inflight.current === token) inflight.current = 0
    }
  }, [topicId, windowMessages, omitted, summary.messages, summary.hasMore, summary.loading, onBeforePrepend])

  return { ...summary, pageSize: HISTORY_PAGE_SIZE, loadOlder }
}
