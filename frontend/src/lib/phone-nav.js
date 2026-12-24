// #372 Phone shell navigation (<= 860px). Pure helpers plus the browser-history rule for the topic chat, which opens
// as a detail screen on top of the root tabs. No JSX, so node --test can import it.
import { withTopicParam } from './topic-locator.js'

/** Same cap everywhere a count sits on a button. */
export const countLabel = n => (n > 99 ? '99+' : String(n))

const topicParam = href => {
  try { return new URL(href).searchParams.get('topic') || '' } catch { return '' }
}

/** A topic link, or a reload inside a chat, starts on the chat. Everything else starts on the topic list. */
export function initialPhonePanel({ location } = globalThis.window || {}) {
  return topicParam(location?.href) ? 'chat' : 'home'
}

/**
 * On a phone an address with ?topic= is a chat and one without is a root screen, so the browser / Android back key
 * closes a chat exactly like the button does. `sync()` runs after every render with what is on screen; it only acts
 * when the chat opens or closes.
 *
 * - open: push an entry that carries ?topic=, unless the address already names a topic (a link, a rotated tablet).
 * - close: step back over the pushed entry (`state.icChat`). A chat opened from a link has none, so its address loses
 *   ?topic= instead and a reload stays on the list.
 * - the user's back / forward: `onPop(topicId)` moves the screen, '' meaning a root screen. It returns true to keep the
 *   chat open (the key closed something above it), and the chat then gets its entry back.
 * - desktop layouts show chat and board side by side: nothing is pushed or popped there.
 */
export function createPhoneChatHistory({ window: win, onPop }) {
  const { history, location } = win
  let shown = null // null until the first sync: a page that starts on a chat keeps the entry it came with
  let topic = ''
  let stepping = false // our own history.back() has not landed yet

  const push = () => history.pushState({ ...history.state, icChat: true }, '', withTopicParam(location.href, topic))

  const sync = ({ phone, open, topicId }) => {
    const next = Boolean(phone && open)
    if (next) topic = String(topicId || '')
    const changed = shown !== null && shown !== next
    shown = next
    // A chat reopened before our step back lands is settled in onPopState.
    if (!changed || !phone || stepping) return
    const named = topicParam(location.href)
    if (next) {
      if (!named) push()
    } else if (history.state?.icChat) {
      stepping = true
      history.back()
    } else if (named) {
      history.replaceState(history.state, '', withTopicParam(location.href, ''))
    }
  }

  const onPopState = () => {
    const named = topicParam(location.href)
    if (stepping) {
      stepping = false
      if (shown && !named) push()
    } else if (onPop(named)) {
      push()
    }
  }

  win.addEventListener('popstate', onPopState)
  return { sync, dispose: () => win.removeEventListener('popstate', onPopState) }
}
