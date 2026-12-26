import { t as translate } from '../lib/i18n/index.js'
import React from 'react'
import { countLabel } from '../lib/phone-nav.js'

/**
 * Bottom tab bar of the phone shell (<= 860px, #372 / #423). A flex row under .ic-body, not a fixed overlay, so page
 * content, save bars and the chat composer end above it by layout.
 * `current` is the one highlighted tab (phoneTabOf). 更多 opens a sheet: `sheetOpen` is its expanded state, and
 * opening it does not move the highlight.
 * `badges[id]` = { count, title, tone }; a zero count draws nothing. A number asks for attention, so a tab only gets
 * one for things its page lets the user deal with. Work in progress is a state, not a request: it has no badge.
 */
export default function MobileTabBar({ items, current, sheetOpen = false, badges = {}, onSelect }) {
  return (
    <nav className="ic-tabbar" aria-label={translate('mobile.tabs')} data-testid="mobile-tabbar">
      {items.map(({ id, label, shortLabel = label, icon: Icon }) => {
        const active = id === current
        const badge = badges[id]?.count > 0 ? badges[id] : null
        return (
          <button
            key={id}
            type="button"
            className={`ic-tabbar-item${active ? ' is-active' : ''}`}
            aria-current={active ? 'page' : undefined}
            aria-haspopup={id === 'more' ? 'dialog' : undefined}
            aria-expanded={id === 'more' ? sheetOpen : undefined}
            aria-label={badge ? translate('mobile.tabWithBadge', { label, badge: badge.title }) : label}
            title={badge?.title}
            onClick={() => onSelect(id)}
            data-testid={`mobile-tab-${id}`}
          >
            <span className="ic-tabbar-icon">
              <Icon size={23} strokeWidth={active ? 1.9 : 1.55} />
              {badge && <span className={`ic-tabbar-badge is-${badge.tone}`} data-testid={`mobile-tab-badge-${id}`}>{countLabel(badge.count)}</span>}
            </span>
            <span className="ic-tabbar-label">{shortLabel}</span>
          </button>
        )
      })}
    </nav>
  )
}
