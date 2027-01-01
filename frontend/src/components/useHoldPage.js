import { createContext, useContext, useLayoutEffect } from 'react'
import { holdPage } from '../lib/page-build.js'

// A panel that unmounts its editors may also need to warn before leaving.
// Count the holds in that panel only. No draft values leave their owner.
export const DraftCount = createContext(null)

/**
 * #481 For a view that keeps a draft in its state: while `on`, the page does not load a new frontend by itself.
 *
 * It belongs in the component that owns the draft, not next to the field: a field that is off the screen (another tab, a
 * preview, a closed section) says nothing about its text. The page is released when the draft was sent, saved or cleared,
 * and when the owner is unmounted, because the draft is gone with it.
 *
 *   name      one per draft, with the id of what it belongs to
 *   settles   selector of the fields that show the draft. What was typed there is no longer unsaved once `on` is false
 */
export default function useHoldPage(name, on, settles = '') {
  const count = useContext(DraftCount)
  useLayoutEffect(() => {
    if (!on || !count) return
    count(n => n + 1)
    return () => count(n => n - 1)
  }, [on, count])

  // In the same step as the draft itself: between a draft and its hold the page has no moment to reload.
  useLayoutEffect(() => {
    holdPage(name, on, { settles })
    return () => holdPage(name, false, { settles })
  }, [name, on, settles])
}

/** Whether a form holds anything else than when it was opened. */
export const isChanged = (form, opened) => Object.keys(form).some(key => form[key] !== opened[key])
