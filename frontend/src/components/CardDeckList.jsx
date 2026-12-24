import { t as translate } from '../lib/i18n/index.js'
import React, { useLayoutEffect, useRef } from 'react'
import { Check, CheckCheck, ChevronLeft, ChevronRight } from 'lucide-react'
import { formatShanghaiTime } from '../lib/api.js'
import { DECK_ARCHIVE_FILTERS, DECK_PAGE_SIZES, cardReasonIds, deckPagerItems, groupDeckCards } from '../lib/card-deck.js'

export const KIND_LABEL_KEY = Object.freeze({
  decision: 'deck.kindDecision',
  delivery: 'deck.kindDelivery',
  plan: 'deck.kindPlan',
  note: 'deck.kindNote',
})

const GROUP_LABEL_KEY = Object.freeze({ ...KIND_LABEL_KEY, redline: 'deck.groupRedline', read: 'deck.statusRead' })

export const REASON_LABEL_KEY = Object.freeze({
  deploy_redline: 'deck.reasonDeployRedline',
  unreviewed_merge: 'deck.reasonUnreviewedMerge',
  ui_confirmation: 'deck.reasonUiConfirm',
  merge_failed: 'deck.reasonMergeFailed',
  manual_merge: 'deck.reasonManualMerge',
})

const ARCHIVE_LABEL_KEY = Object.freeze({
  active: 'deck.archiveFilterActive',
  archived: 'deck.archiveFilterArchived',
  all: 'deck.archiveFilterAll',
})

/** Where the list stands in the whole tab, and the way to its other pages. The buttons come with a second page. */
function DeckPager({ page, onTurn }) {
  const { total, totalPages, cards, view } = page
  const from = (view.page - 1) * view.pageSize + 1
  const step = (to, label, icon, testId) => {
    const off = to < 1 || to > totalPages
    // aria-disabled instead of disabled: the button the user has just pressed keeps the focus on the last page.
    return (
      <button type="button" className="ic-deck-page-step" aria-disabled={off} onClick={() => { if (!off) onTurn({ page: to }) }} data-testid={testId}>
        {to < view.page && icon}
        <span>{label}</span>
        {to > view.page && icon}
      </button>
    )
  }
  return (
    <div className="ic-deck-pager" data-testid="deck-pager">
      <div className="ic-deck-pager-info">
        <span data-testid="deck-pager-info">
          {translate('deck.pagerInfo', { total, page: view.page, pages: totalPages, from, to: from + cards.length - 1 })}
        </span>
        {total > DECK_PAGE_SIZES[0] && (
          <span className="ic-deck-page-size" role="group" aria-label={translate('deck.pagerSize')}>
            <span aria-hidden="true">{translate('deck.pagerSize')}</span>
            {DECK_PAGE_SIZES.map(size => (
              <button
                key={size}
                type="button"
                className="ic-deck-page-btn"
                aria-pressed={size === view.pageSize}
                onClick={() => { if (size !== view.pageSize) onTurn({ pageSize: size }) }}
                data-testid={`deck-page-size-${size}`}
              >
                {size}
              </button>
            ))}
          </span>
        )}
      </div>
      {totalPages > 1 && (
        <nav className="ic-deck-pages" aria-label={translate('deck.pagerAria')}>
          {step(view.page - 1, translate('deck.pagerPrev'), <ChevronLeft size={13} aria-hidden="true" />, 'deck-page-prev')}
          {deckPagerItems(view.page, totalPages).map((n, i) => (n === 0
            ? <span key={`gap-${i}`} className="ic-deck-page-gap" aria-hidden="true">…</span>
            : (
              <button
                key={n}
                type="button"
                className="ic-deck-page-btn"
                aria-label={translate('deck.pagerPage', { page: n })}
                aria-current={n === view.page ? 'page' : undefined}
                onClick={() => { if (n !== view.page) onTurn({ page: n }) }}
                data-testid={`deck-page-${n}`}
              >
                {n}
              </button>
            )))}
          {step(view.page + 1, translate('deck.pagerNext'), <ChevronRight size={13} aria-hidden="true" />, 'deck-page-next')}
        </nav>
      )}
    </div>
  )
}

/**
 * The left column of the wish desk: one page of the tab, with the pager under it. The open tab is grouped (redline,
 * decision, delivery, plan, then the notes); the closed tab puts the notes that were read last and can show archived
 * cards. The rows are one Tab stop: arrows move through them and select, Enter or a click opens.
 */
export default function CardDeckList({
  tab, archive, cards, page, groupCounts, activeCardId, state, locked, onTurn, onSelect, onOpen, onRead, onReadAll,
}) {
  const listRef = useRef(null)
  const groups = groupDeckCards(cards, tab)
  // Another page starts at its top, or at the card that was looked up on it.
  const place = page ? `${page.view.page}/${page.view.pageSize}` : ''
  useLayoutEffect(() => {
    if (!listRef.current) return
    listRef.current.scrollTop = 0
    listRef.current.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
  }, [tab, archive, place])
  const tabStop = cards.some(c => c.id === activeCardId) ? activeCardId : groups[0]?.cards[0]?.id

  const onKeyDown = e => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    const rows = [...listRef.current.querySelectorAll('[data-row-id]')]
    const at = rows.indexOf(e.target)
    if (at < 0) return
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1 }[e.key]
    if (to === undefined) return
    e.preventDefault()
    const row = rows[Math.max(0, Math.min(rows.length - 1, to))]
    onSelect(row.dataset.rowId)
    row.focus()
  }

  const metaOf = card => {
    const todo = card.todoId ? (state?.todos || []).find(t => t.id === card.todoId) : null
    const project = card.projectId ? (state?.projects || []).find(p => p.id === card.projectId) : null
    const number = todo?.number ?? card.facts?.todo?.number ?? 0
    const questions = Array.isArray(card.questions) ? card.questions.length : 0
    return [
      tab === 'open' ? '' : translate(KIND_LABEL_KEY[card.kind] || KIND_LABEL_KEY.decision),
      card.status === 'declined' ? translate('deck.statusDeclined') : '',
      card.archivedAt ? translate('deck.archiveFilterArchived') : '',
      ...cardReasonIds(card).map(id => translate(REASON_LABEL_KEY[id])),
      number > 0 ? `#${number}` : '',
      project ? (project.displayName || project.name) : '',
      questions > 1 ? translate('deck.listQuestionCount', { count: questions }) : '',
      formatShanghaiTime(tab === 'open' ? card.createdAt : (card.updatedAt || card.createdAt)),
      card.status === 'put_aside' ? card.putAsideNote : '',
    ].filter(Boolean).join(' · ')
  }

  // Pinned under the list. Only what waits for the user keeps the whole height while one page holds it: there the pager is
  // the last line of the list.
  const pager = page?.total > 0 && <DeckPager page={page} onTurn={onTurn} />
  const pinned = tab !== 'open' || page?.total > DECK_PAGE_SIZES[0]
  const list = (
    <nav className="ic-deck-list" aria-label={translate('deck.listAria')} ref={listRef} onKeyDown={onKeyDown} data-testid="deck-list">
      {groups.map(group => (
        <section
          key={group.id || tab}
          className={`ic-deck-group${group.id === 'redline' ? ' is-redline' : ''}${group.id === 'note' ? ' is-notes' : ''}`}
          data-testid={group.id ? `deck-group-${group.id}` : undefined}
        >
          {group.id && (
            <h3 className="ic-deck-group-head">
              <span>{translate(GROUP_LABEL_KEY[group.id])}</span>
              {tab === 'open' && <span className="ic-deck-group-count">{groupCounts[group.id] || group.cards.length}</span>}
              {group.id === 'note' && (
                <>
                  <span className="ic-deck-group-hint">{translate('deck.notesNotPending')}</span>
                  <button type="button" className="ic-deck-read-all" disabled={locked} onClick={onReadAll} data-testid="deck-read-all">
                    <CheckCheck size={12} aria-hidden="true" />
                    <span>{translate(page?.totalPages > 1 && group.cards.length < groupCounts.note ? 'deck.markPageRead' : 'deck.markAllRead')}</span>
                  </button>
                </>
              )}
            </h3>
          )}
          <ul className="ic-deck-rows">
            {group.cards.map(card => {
              const active = card.id === activeCardId
              const oneLine = group.id === 'note'
              const meta = metaOf(card)
              return (
                <li key={card.id} className={`ic-deck-row${oneLine ? ' is-note' : ''}${active ? ' is-active' : ''}`}>
                  <button
                    type="button"
                    className="ic-deck-row-main"
                    aria-current={active ? 'true' : undefined}
                    tabIndex={card.id === tabStop ? 0 : -1}
                    data-autofocus={active ? '' : undefined}
                    data-row-id={card.id}
                    data-testid={`deck-row-${card.id}`}
                    title={oneLine ? `${card.title} · ${meta}` : card.title}
                    onClick={() => onOpen(card.id)}
                  >
                    <span className="ic-deck-row-title">{card.title}</span>
                    {!oneLine && <span className="ic-deck-row-meta">{meta}</span>}
                  </button>
                  {oneLine && (
                    <button
                      type="button"
                      className="ic-deck-row-read"
                      disabled={locked}
                      tabIndex={card.id === tabStop ? 0 : -1}
                      aria-label={translate('deck.markReadTitle', { title: card.title })}
                      onClick={() => onRead(card)}
                      data-testid={`deck-row-read-${card.id}`}
                    >
                      <Check size={12} aria-hidden="true" />
                      <span>{translate('deck.markRead')}</span>
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        </section>
      ))}
      {!pinned && pager}
    </nav>
  )

  return (
    <div className={`ic-deck-side${cards.length > 0 ? '' : ' is-bare'}`} data-testid="deck-side">
      {tab === 'closed' && (
        <div className="ic-deck-filter" role="group" aria-label={translate('deck.archiveFilterAria')}>
          {DECK_ARCHIVE_FILTERS.map(id => (
            <button
              key={id}
              type="button"
              className="ic-deck-page-btn"
              aria-pressed={id === archive}
              onClick={() => { if (id !== archive) onTurn({ archive: id }) }}
              data-testid={`deck-archive-${id}`}
            >
              {translate(ARCHIVE_LABEL_KEY[id])}
            </button>
          ))}
        </div>
      )}
      {cards.length > 0 && list}
      {pinned && pager}
    </div>
  )
}
