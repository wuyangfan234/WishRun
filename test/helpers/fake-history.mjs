/** A window with a session history whose traversal is asynchronous, like a browser: go() lands on a later turn. */
export function fakeWindow(href) {
  const entries = [{ url: new URL(href), state: null }]
  let at = 0
  let left = false
  let steps = 0
  const listeners = new Set()
  const fire = () => { for (const fn of listeners) fn({ state: entries[at].state }) }
  const travel = step => setTimeout(() => {
    if (!entries[at + step]) {
      if (step < 0) left = true
      return
    }
    at += step
    fire()
  }, 0)
  return {
    entries: () => entries.map(e => e.url.search + e.url.hash),
    at: () => at,
    /** True once back was pressed with nothing left to go back to: the browser would leave the page. */
    left: () => left,
    /** How often the page itself called go(): each call would cancel a page load that has just started. */
    steps: () => steps,
    /** A restored tab: only the entry on screen survived, the ones around it are gone. */
    dropBelow() { entries.splice(0, Infinity, entries[at]); at = 0 },
    /** A click on <a href="#…">: a new entry without the app's state. */
    openHash(hash) {
      entries.splice(++at, Infinity, { url: new URL(hash, entries[at - 1].url), state: null })
      fire()
    },
    location: { get href() { return entries[at].url.href }, get search() { return entries[at].url.search } },
    history: {
      get state() { return entries[at].state },
      get length() { return entries.length },
      pushState(state, _title, url) { entries.splice(++at, Infinity, { url: new URL(url, entries[at - 1].url), state }) },
      replaceState(state, _title, url) { entries[at] = { url: new URL(url, entries[at].url), state } },
      go(step) { steps++; travel(step) },
      back: () => travel(-1),
      forward: () => travel(1),
    },
    addEventListener: (type, fn) => type === 'popstate' && listeners.add(fn),
    removeEventListener: (_type, fn) => listeners.delete(fn),
  }
}

/** Enough turns for a traversal, the screen's reaction and a corrective step to land. */
export async function landed() {
  for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0))
}
