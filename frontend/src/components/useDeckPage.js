// #370 The one page of cards the Wish Desk lists, read from the kernel by tab, archive filter and page number. While the
// desk is open every card event patches that page at once and has it read again a moment later, so what moved up from the
// next page and what came in are there without a click.
import { useCallback, useEffect, useRef, useState } from 'react'
import { openWorkbenchStream, rpc } from '../lib/api.js'
import { DECK_PAGE_SIZES, applyCardToPage, changesDeckCards, deckPageQuery } from '../lib/card-deck.js'

const FIRST_VIEW = Object.freeze({ tab: 'open', archive: 'active', page: 1, pageSize: DECK_PAGE_SIZES[0], locateCardId: '' })
const REFRESH_DELAY_MS = 120

/** `cards`: every pending card there is, on any page. */
export default function useDeckPage({ open, cards, onError }) {
  const [view, setView] = useState(FIRST_VIEW) // what the user asked for
  const [data, setData] = useState(null) // the last answer, with the view it answers
  const [loading, setLoading] = useState(false)
  const [arrivedCardIds, setArrivedCardIds] = useState([]) // cards that came to the open ones since the desk was opened, on any page
  const viewRef = useRef(FIRST_VIEW)
  const answeredRef = useRef(null)
  const requestRef = useRef(null)
  const timerRef = useRef(null)
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError
  const cardsRef = useRef(cards)
  cardsRef.current = cards

  const show = useCallback(next => {
    viewRef.current = next
    setView(next)
  }, [])

  /** Reads the page again or, with `patch`, goes to another one. A request that a newer one overtook changes nothing. */
  const load = useCallback(async (patch = null) => {
    clearTimeout(timerRef.current)
    if (patch) show({ ...viewRef.current, locateCardId: '', ...patch })
    const asked = viewRef.current
    const request = { changed: [] } // cards that changed while this request is on its way
    requestRef.current = request
    setLoading(true)
    try {
      let answer = await rpc('list-cards', deckPageQuery(asked))
      // The last card of the last page was handled, or the list got shorter elsewhere: step back to where cards are.
      if (answer.cards.length === 0 && answer.total > 0) {
        answer = await rpc('list-cards', deckPageQuery({ ...asked, page: answer.totalPages }))
      }
      if (request !== requestRef.current) return
      const shown = { ...asked, locateCardId: '', page: answer.total > 0 ? answer.page : 1 }
      answeredRef.current = shown
      show(shown)
      setData(request.changed.reduce(applyCardToPage, { ...answer, view: shown }))
      setLoading(false)
    } catch (err) {
      if (request !== requestRef.current) return
      // Say so and stay on the page that is there, instead of showing the other one as empty.
      if (answeredRef.current) show(answeredRef.current)
      setLoading(false)
      onErrorRef.current(err)
    }
  }, [show])

  /** For a desk that has just been opened: nothing from last time. */
  const reset = useCallback(() => {
    answeredRef.current = null
    show({ ...FIRST_VIEW, pageSize: viewRef.current.pageSize })
    setData(null)
    setArrivedCardIds([])
  }, [show])

  useEffect(() => {
    if (!open) return undefined
    let dropped = false
    const refreshSoon = () => {
      clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => load(), REFRESH_DELAY_MS)
    }
    const close = openWorkbenchStream(evt => {
      const type = String(evt?.type || '')
      if (!changesDeckCards(type)) return
      const card = evt.data?.card
      if (card?.id) {
        const isNew = card.kind === 'note' ? type === 'core.card.created' : !cardsRef.current.some(c => c.id === card.id && c.status === 'open')
        requestRef.current?.changed.push(card)
        setData(prev => (prev ? applyCardToPage(prev, card) : prev))
        setArrivedCardIds(prev => {
          if (card.status !== 'open') return prev.filter(id => id !== card.id)
          return isNew ? [...prev.filter(id => id !== card.id), card.id] : prev
        })
      }
      refreshSoon()
    }, status => {
      // Events were lost while the stream was down.
      if (status === 'connected' && dropped) refreshSoon()
      dropped = status !== 'connected'
    })
    return () => {
      clearTimeout(timerRef.current)
      requestRef.current = null
      close()
    }
  }, [open, load])

  return { view, data, loading, load, reset, arrivedCardIds, setArrivedCardIds }
}
