// Phone shell navigation (<= 860px, #372 / #423). Pure helpers, no JSX and no DOM, so node --test can import them.
//
// Three rules live here:
// - which bottom tab is current and what a tap on a tab does (phoneTabOf, tapPhoneTab);
// - what lies on top of a root page, and in which order it closes (createLayers);
// - how the browser / Android back key follows that order (createPhoneHistory).
import { withTopicParam } from './topic-locator.js'

/** Same cap everywhere a count sits on a button. */
export const countLabel = n => (n > 99 ? '99+' : String(n))

const topicParam = href => {
  try { return new URL(href).searchParams.get('topic') || '' } catch { return '' }
}

/**
 * Where the phone is inside the workbench. `panel` is the root page of the two workbench tabs; `chat` is the topic
 * whose chat covers the topic list, '' for none. The board never covers or closes a chat: it only hides it, so the
 * topics tab brings the same chat back.
 * A topic link, or a reload inside a chat, starts on that chat. Everything else starts on the topic list.
 */
export function initialPhoneState({ location } = globalThis.window || {}) {
  return { panel: 'topics', chat: topicParam(location?.href) }
}

/** Bottom tabs, left to right. `more` opens a sheet; the others are root pages. */
export const PHONE_TABS = ['topics', 'board', 'agents', 'quota', 'more']

/**
 * The one highlighted tab. An open chat still belongs to `topics` and an open Agent to `agents`. Schedules, the
 * knowledge base and settings are reached through 更多, so `more` stays highlighted on those pages. Opening the sheet
 * moves nothing, so it does not change the highlight either.
 */
export function phoneTabOf({ view, panel }) {
  if (view === 'workbench') return panel
  return view === 'agents' || view === 'quota' ? view : 'more'
}

/**
 * What a tap on `tab` does:
 * - `{ sheet: true }`: open 更多 over the current page.
 * - `{ root: true }`: the tab is already current. Close its detail (chat, Agent) first; at the root scroll to the top.
 * - `{ view, panel? }`: go to that root page. The open chat is kept, so coming back to `topics` returns to it.
 */
export function tapPhoneTab(where, tab) {
  if (tab === 'more') return { sheet: true }
  if (tab === phoneTabOf(where)) return { root: true }
  return tab === 'topics' || tab === 'board' ? { view: 'workbench', panel: tab } : { view: tab }
}

/** Stacking order of everything the back key can close. Within a rank the one opened last is on top. */
export const LAYER = { detail: 1, sheet: 2, desk: 3, card: 4, dialog: 5 }

/** The open layers, bottom to top. Each registers when it opens and unregisters however it closes. */
export function createLayers() {
  const stack = []
  let listener = () => {}
  return {
    open(rank, close) {
      const layer = { rank, close }
      stack.splice(stack.findLastIndex(l => l.rank <= rank) + 1, 0, layer)
      listener()
      return () => {
        const at = stack.indexOf(layer)
        if (at < 0) return
        stack.splice(at, 1)
        listener()
      }
    },
    count: () => stack.length,
    closeTop: (n = 1) => stack.slice(-n).reverse().forEach(layer => layer.close()),
    onChange(fn) { listener = fn },
  }
}

/** The page's own stack (components/useBackLayer.js). */
export const phoneLayers = createLayers()

const STEP_LANDS_MS = 1000

/**
 * Keeps one history entry per open layer: `history.state.icDepth` is the number of layers an entry stands for, 0 being
 * a root page. Back therefore closes the top layer and nothing else, on a root page it is the browser's again, and a
 * layer closed by its own button takes its entry with it, so no dead entry is left behind.
 *
 * - `update({ phone, topicId })` runs after every render; `topicId` is the chat on screen and becomes ?topic=.
 * - A layer that stays open when asked to close (unsaved changes) gets its entry back.
 * - Forward onto a chat's entry calls `onForward(topicId)`; forward onto any other closed layer returns.
 * - An entry somebody else made (a link to #heading in a message) counts as the place where it was made.
 * - Only the user moves through history: by the back key, or by closing a layer on the phone layout. history.go() is
 *   asynchronous and cancels a page load that starts meanwhile, so neither a change of layout nor a reload calls it.
 * - The desktop layout pushes nothing and leaves the entries it finds. Entries whose layer is gone when the phone
 *   layout returns, or after a reload, are `spare`: the next layers use them up, and the back key passes over them, so
 *   none costs a press.
 */
export function createPhoneHistory({ window: win, layers, onForward }) {
  const { history, location } = win
  let shown = { phone: false, topicId: '' }
  let started = false
  let queued = false
  let stepping = 0 // timer, set while our own history.go() has not landed yet
  let spare = 0 // entries at the current one and below that stand for no layer any more

  // An address that already names the right chat (or none) stays as it was written: no re-encoding, no new order.
  const write = (method, depth, topicId, href = location.href) =>
    history[method]({ ...history.state, icDepth: depth }, '', topicParam(href) === topicId ? href : withTopicParam(href, topicId))

  const step = n => {
    history.go(n)
    // A restored tab may have lost the entries below. Such a step never lands, so this entry is taken for what is open.
    stepping = setTimeout(() => {
      stepping = 0
      if (shown.phone) write('replaceState', layers.count(), shown.topicId)
      queue()
    }, STEP_LANDS_MS)
  }

  const settle = () => {
    queued = false
    if (stepping) return
    const want = layers.count()
    const stamped = history.state?.icDepth
    if (!shown.phone) {
      spare = stamped ?? spare
      return
    }
    // The entry the page was loaded on is a root page. A link straight to a chat gets the topic list underneath.
    const depth = stamped ?? (started ? want + spare : 0)
    if (!started) spare = depth
    started = true
    spare = Math.min(spare, Math.max(0, depth - want))
    if (depth > want + spare) step(want + spare - depth)
    else if (depth < want) {
      const href = location.href // a link keeps its address as it was written
      if (stamped === undefined) write('replaceState', depth, '')
      for (let d = depth + 1; d <= want; d++) write('pushState', d, shown.topicId, href)
    } else if (stamped === undefined || topicParam(location.href) !== shown.topicId) {
      write('replaceState', depth, shown.topicId)
    }
  }
  // One settle per batch of changes: closing a sheet to open a drawer reuses the entry.
  const queue = () => {
    if (queued) return
    queued = true
    queueMicrotask(settle)
  }

  const onPopState = () => {
    const depth = history.state?.icDepth
    if (stepping || depth === undefined) {
      clearTimeout(stepping)
      stepping = 0
      queue()
      return
    }
    const at = depth - spare // the layers this entry still stands for
    const open = shown.phone ? layers.count() : 0
    if (at < 0 && !open) {
      // Back from a root page, onto an entry nothing stands on: the press goes on to where it was meant to go.
      spare = depth
      history.go(-1)
      return
    }
    if (!shown.phone) {
      queue()
      return
    }
    const topicId = topicParam(location.href)
    if (at < open) layers.closeTop(open - at)
    else if (at > open && topicId && topicId !== shown.topicId) onForward(topicId)
    // After the screen has followed: whatever refused to close or to open is settled now.
    setTimeout(queue, 0)
  }

  win.addEventListener('popstate', onPopState)
  layers.onChange(queue)
  return {
    update(next) {
      shown = next
      queue()
    },
    dispose() {
      clearTimeout(stepping)
      win.removeEventListener('popstate', onPopState)
      layers.onChange(() => {})
    },
  }
}
