import { t as translate } from '../lib/i18n/index.js'
import React from 'react'
import { ChevronDown } from 'lucide-react'

/**
 * #372 Left side of the phone top bar on a root tab: the page name, then the live-stream dot and the current project.
 * The project button opens the navigation drawer (projects, topics, new, settings); its hit area covers the title.
 */
export default function MobilePageHead({ title, context, sseStatus, sseLabel, navOpen, onToggleNav }) {
  const live = translate('stream.status', { status: sseLabel })
  return (
    <div className="ic-phone-head">
      <h1 className="ic-phone-head-title">{title}</h1>
      <div className="ic-phone-head-sub">
        <span className="ic-phone-head-live" role="status" title={live} aria-label={live} data-sse-status={sseStatus} data-testid="topbar-sse-status">
          <span className={`ic-sse-dot ${sseStatus}`} />
          {sseStatus !== 'connected' && <span>{sseLabel}</span>}
        </span>
        <button
          type="button"
          className="ic-mobile-menu-btn"
          onClick={onToggleNav}
          aria-expanded={navOpen}
          aria-label={navOpen ? translate('app.closeNavigation') : translate('app.openNavigation')}
        >
          <span className="ic-phone-head-context">{context}</span>
          <ChevronDown size={14} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
