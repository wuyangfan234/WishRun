import { t as translate } from './i18n/index.js'
// Live, held and saved versions of a reply share one data-chat-id.
export function visibleMessageAnchor(box) {
  const view = box.getBoundingClientRect()
  for (const el of box.querySelectorAll('[data-chat-id]')) {
    const rect = el.getBoundingClientRect()
    if (rect.top >= view.bottom) break
    if (rect.bottom > view.top && rect.height) {
      return { msgId: el.dataset.chatId, top: rect.top - view.top, gap: distanceFromBottom(box) }
    }
  }
  return null
}

// Before a page of earlier messages lands above: every message on screen, in the order to hold on to. The first
// message of the list comes last, because what precedes it decides its label and its grouping.
export function readingAnchors(box) {
  const view = box.getBoundingClientRect()
  const gap = distanceFromBottom(box)
  const all = box.querySelectorAll('[data-chat-id]')
  const first = []
  const rest = []
  for (const el of all) {
    const rect = el.getBoundingClientRect()
    if (rect.top >= view.bottom) break
    if (rect.bottom > view.top && rect.height) (el === all[0] ? first : rest).push({ msgId: el.dataset.chatId, top: rect.top - view.top, gap })
  }
  return [...rest, ...first]
}

// The first of those anchors whose message is still in the list (regrouping can take one away).
export function survivingAnchor(box, anchors) {
  return anchors.find(entry => box.querySelector(`[data-chat-id="${CSS.escape(entry.msgId)}"]`)) || null
}

// scrollTop changes synchronously, but the browser delivers scroll later.
// Only a clamp to a shorter list can move the reader without a new scroll.
export function hasPendingScroll(box, previousTop) {
  const maxTop = Math.max(0, box.scrollHeight - box.clientHeight)
  return box.scrollTop !== Math.min(previousTop, maxTop)
}

// Keep the replacement's scroll range stable while the reader is still on
// the held reply. Only the message's position (never B's height) moves scrollTop.
export function restoreMessageAnchor(box, anchor, history) {
  if (!anchor || !box?.clientHeight) return
  const el = box.querySelector(`[data-chat-id="${CSS.escape(anchor.msgId)}"]`)
  if (!el) return releaseReplyRange(history)
  const top = el.getBoundingClientRect().top - box.getBoundingClientRect().top
  const target = Math.round(box.scrollTop + top - anchor.top)
  if (history && anchor.holding) {
    const range = history.parentElement
    const delta = target + anchor.gap + box.clientHeight - box.scrollHeight
    const height = range.getBoundingClientRect().height + delta
    // Only reserve the offscreen tail. A larger new reply needs its own
    // scroll range. User scrolling or resuming follow releases it as well.
    if (history.getBoundingClientRect().height - height > anchor.gap) {
      releaseReplyRange(history)
      anchor.holding = false
    } else if (delta) {
      range.style.height = `${height}px`
      range.style.overflow = 'clip'
    }
  }
  if (target !== box.scrollTop) box.scrollTop = target
}

export function releaseReplyRange(history) {
  if (!history) return
  history.parentElement.style.height = ''
  history.parentElement.style.overflow = ''
}

/** Within this many px of the bottom the reader counts as "at the bottom" and new content follows. */
export const STICK_THRESHOLD_PX = 40

/** Distance from the bottom of a scroll box, never negative. */
export function distanceFromBottom({ scrollTop = 0, scrollHeight = 0, clientHeight = 0 } = {}) {
  return Math.max(0, Number(scrollHeight) - Number(scrollTop) - Number(clientHeight))
}

export function isNearBottom(box, threshold = STICK_THRESHOLD_PX) {
  return distanceFromBottom(box) < threshold
}

/**
 * Next "follow new content" flag after a scroll event.
 * Near the bottom → follow. Moving up away from the bottom → stop following (the reader is reading history).
 * Moving down but not yet near the bottom (a smooth scroll in flight, or the reader scrolling down) → keep the
 * previous flag, so our own smooth scroll never switches following off half-way.
 */
export function nextStickState(prevStick, prevScrollTop, box, threshold = STICK_THRESHOLD_PX) {
  // Keep following at the boundary, but a detached reader must come back inside it.
  if (isNearBottom(box, threshold) || (prevStick && distanceFromBottom(box) === threshold)) return true
  if (Number(box?.scrollTop) < Number(prevScrollTop)) return false
  return Boolean(prevStick)
}

// A layout change and a scroll can land in one frame. Growth must not make a
// reader who was within 40px look detached. Shrinkage can clamp scrollTop, but
// any extra movement upwards still belongs to the reader.
export function followAfterResize(previousTop, previousBottom, box) {
  if (previousBottom - box.scrollTop <= STICK_THRESHOLD_PX) return true
  const shrink = Math.max(0, previousBottom - (box.scrollHeight - box.clientHeight))
  return nextStickState(true, previousTop - shrink, box)
}

/**
 * How to follow new content: instant while a run streams (each delta would otherwise restart a smooth
 * animation that never reaches the bottom), smooth once the run has ended.
 */
export function followBehavior({ streaming }) {
  return streaming ? 'auto' : 'smooth'
}

/** Label of the "back to bottom" button: `回到底部` plus the number of new items that arrived meanwhile. */
export function jumpLabel(unread) {
  const n = Math.max(0, Math.floor(Number(unread) || 0))
  return n > 0 ? translate('chatScroll.jumpToBottomNew', { value: n > 99 ? '99+' : n }) : translate('workbench.jumpToBottom')
}
