import React from 'react'
import { Layers } from 'lucide-react'
import { decisionTitle, reviewQuestion } from '../lib/i18n/kernel.js'
import { t as translate } from '../lib/i18n/index.js'
import { isDecisionPutAside } from '../lib/card-deck.js'

/**
 * #346 An open decision outside the Wish Desk: what is asked, how many questions, and the way to its card. It never
 * submits an answer. Only the desk shows every question and names the version that is answered.
 */
export default function DecisionNotice({ question, cards, heading, fallbackTitle, className, onOpenDeck, ...rest }) {
  const shown = reviewQuestion(question)
  const questions = Array.isArray(question.questions) ? question.questions : []
  const first = questions[0]?.prompt || ''
  const brief = first && first !== question.title ? first : shown.why
  const putAside = isDecisionPutAside(question, cards)
  return (
    <div
      {...rest}
      className={`${className} ic-decision-notice${putAside ? ' is-put-aside' : ''}`}
      data-testid="decision-notice"
      data-card-id={question.cardId || ''}
    >
      <div className="ic-decision-notice-head">
        <strong>{putAside ? translate('decision.putAside') : heading}{decisionTitle(shown.title) || fallbackTitle}</strong>
        <span className="ic-badge">{translate('decision.questionCount', { count: questions.length || 1 })}</span>
      </div>
      {brief && <div className="ic-decision-notice-brief">{brief}</div>}
      <button
        type="button"
        className={`ic-btn sm${putAside ? '' : ' primary'}`}
        onClick={() => onOpenDeck?.(question.cardId || '')}
        data-testid="decision-open-desk"
      >
        <Layers size={13} aria-hidden="true" />
        {translate('decision.openDesk')}
      </button>
    </div>
  )
}
