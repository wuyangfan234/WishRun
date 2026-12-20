import { localeTag, t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, Layers } from 'lucide-react'
import { OrbitBoardIcon, OrbitInboxIcon, OrbitTopicIcon } from './Icons.jsx'
import { AllClearIllustration } from './BrandIllustrations.jsx'
import { collectPendingApprovals } from '../lib/approvals.js'
import { listUnmatchedOpenCards } from '../lib/card-deck.js'
import { usePresence } from '../lib/motion.js'
import useDialogFocus from './useDialogFocus.js'

const DECK_KIND_BADGE = Object.freeze({
  decision: { key: 'approvalInbox.cardDecision', tone: 'warn' },
  delivery: { key: 'approvalInbox.cardDelivery', tone: 'accent' },
  plan: { key: 'approvalInbox.cardPlan', tone: 'info' },
  note: { key: 'approvalInbox.cardNote', tone: 'neutral' },
})

/** Topbar aggregated human-approval inbox pill + popover. Quiet icon when clear, crisp pill when pending. */
export default function ApprovalInbox({ state, cards = [], onSelectTopic, onSelectTodo, onOpenDeck }) {
  const [open, setOpen] = useState(false)
  const { mounted, closing, onAnimationEnd } = usePresence(open, 130, 'ic-pop-exit')
  const wrapRef = useRef(null)
  // Non-modal popover: on open, focus moves to the first pending item (or the popover when the inbox is empty); after
  // Esc it returns to the inbox button. No Tab trap, and a click elsewhere keeps the focus it chose.
  const popoverRef = useRef(null)
  useDialogFocus(popoverRef, { open, trap: false, bodySelector: '.ic-inbox-list' })
  const items = useMemo(() => collectPendingApprovals(state), [localeTag(), state])
  const extraCards = useMemo(() => listUnmatchedOpenCards(cards, items, state), [cards, items, state])
  const putAsideCount = useMemo(
    () => (Array.isArray(cards) ? cards.filter(c => c?.status === 'put_aside').length : 0),
    [cards],
  )
  const count = items.length + extraCards.length

  useEffect(() => {
    if (!open) return undefined
    const onDown = e => { if (!wrapRef.current?.contains(e.target)) setOpen(false) }
    const onKey = e => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const openItem = item => {
    setOpen(false)
    if (item.todoId) onSelectTodo?.(item.todoId)
    else if (item.topicId) onSelectTopic?.(item.topicId)
  }

  const openDeck = (cardId = '') => {
    setOpen(false)
    onOpenDeck?.(cardId)
  }

  return (
    <div className="ic-inbox-wrap" ref={wrapRef}>
      <button
        type="button"
        className={count > 0 ? 'ic-inbox-pill has-items' : 'ic-btn icon ic-inbox-idle'}
        onClick={() => setOpen(v => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={count > 0 ? translate('approvalInbox.decisionsNeeded', { count }) : translate('approvalInbox.noDecisionsPending')}
        title={count > 0 ? translate('approvalInbox.itemsNeedYourReplyOrApproval', { count }) : translate('approvalInbox.noDecisionsPending2')}
        data-testid="approval-inbox-btn"
      >
        <OrbitInboxIcon size={count > 0 ? 14 : 16} strokeWidth={1.7} />
        {count > 0 && (
          <>
            <span className="ic-inbox-pill-text">{translate('approvalInbox.pending')}</span>
            <span className="ic-inbox-pill-count">{count > 99 ? '99+' : count}</span>
          </>
        )}
      </button>

      {mounted && (
        <div
          ref={popoverRef}
          className={`ic-inbox-popover${closing ? ' is-closing' : ''}`}
          role="dialog"
          aria-label={translate('approvalInbox.myApprovals')}
          tabIndex={-1}
          data-testid="approval-inbox-popover"
          data-presence={closing ? 'closing' : 'open'}
          inert={closing ? true : undefined}
          onAnimationEnd={onAnimationEnd}
        >
          <div className="ic-inbox-head">
            <strong>{translate('approvalInbox.myApprovals')}</strong>
            <div className="ic-inbox-head-actions">
              <span className="ic-hint">{count > 0 ? translate('approvalInbox.pending2', { count }) : translate('approvalInbox.allClear')}</span>
              {onOpenDeck && (
                <button
                  type="button"
                  className="ic-inbox-deck-btn"
                  onClick={() => openDeck('')}
                  title={translate('approvalInbox.openDeckTitle')}
                  data-testid="approval-open-deck-btn"
                >
                  <Layers size={12} aria-hidden="true" />
                  <span>{translate('approvalInbox.openDeck')}</span>
                </button>
              )}
            </div>
          </div>
          {count === 0 ? (
            <div className="ic-inbox-empty">
              <AllClearIllustration size={52} />
              <span>{translate('approvalInbox.nothingNeedsYourApproval')}</span>
            </div>
          ) : (
            <div className="ic-inbox-list">
              {items.map(item => (
                <button
                  key={item.key}
                  type="button"
                  className="ic-inbox-item"
                  onClick={() => openItem(item)}
                  data-testid={`approval-item-${item.kind}`}
                >
                  <span className="ic-inbox-item-icon" aria-hidden="true">
                    {item.todoId ? <OrbitBoardIcon size={14} /> : <OrbitTopicIcon size={14} />}
                  </span>
                  <span className="ic-inbox-item-body">
                    <span className="ic-inbox-item-top">
                      <span className="ic-inbox-item-title">{item.title}</span>
                      <span className={`ic-badge ${item.tone}`}>{item.badge}</span>
                    </span>
                    <span className="ic-inbox-item-sub">{item.subtitle}</span>
                  </span>
                  <ChevronRight size={13} className="ic-inbox-item-arrow" aria-hidden="true" />
                </button>
              ))}
              {extraCards.map(card => {
                const badge = DECK_KIND_BADGE[card.kind] || DECK_KIND_BADGE.decision
                return (
                  <button
                    key={`card:${card.id}`}
                    type="button"
                    className="ic-inbox-item"
                    onClick={() => openDeck(card.id)}
                    data-testid={`approval-item-card-${card.kind}`}
                  >
                    <span className="ic-inbox-item-icon" aria-hidden="true">
                      <Layers size={14} />
                    </span>
                    <span className="ic-inbox-item-body">
                      <span className="ic-inbox-item-top">
                        <span className="ic-inbox-item-title">{card.title}</span>
                        <span className={`ic-badge ${badge.tone}`}>{translate(badge.key)}</span>
                      </span>
                      <span className="ic-inbox-item-sub">{card.summary || translate('approvalInbox.openInDeck')}</span>
                    </span>
                    <ChevronRight size={13} className="ic-inbox-item-arrow" aria-hidden="true" />
                  </button>
                )
              })}
            </div>
          )}
          {onOpenDeck && putAsideCount > 0 && (
            <div className="ic-inbox-foot-deck">
              <span>{translate('approvalInbox.putAsideHint', { count: putAsideCount })}</span>
              <button
                type="button"
                className="ic-btn sm ghost"
                onClick={() => openDeck('')}
                data-testid="approval-open-deck-put-aside"
              >
                {translate('approvalInbox.openInDeck')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
