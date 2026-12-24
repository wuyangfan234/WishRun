import { t as translate } from '../lib/i18n/index.js'
import React from 'react'
import { countLabel } from '../lib/phone-nav.js'

/**
 * #372 Bottom tab bar of the phone shell (<= 860px). A flex row under .ic-body, not a fixed overlay, so page content
 * and save bars end above it by layout. The same items as the sidebar's primary navigation, short labels.
 * `badges[id]` = { count, title, tone }; a zero count draws nothing.
 */
export default function MobileTabBar({ items, view, badges = {}, onNavigate }) {
  return (
    <nav className="ic-tabbar" aria-label={translate('mobile.tabs')} data-testid="mobile-tabbar">
      {items.map(({ id, label, shortLabel, icon: Icon }) => {
        const active = id === view
        const badge = badges[id]?.count > 0 ? badges[id] : null
        return (
          <button
            key={id}
            type="button"
            className={`ic-tabbar-item${active ? ' is-active' : ''}`}
            aria-current={active ? 'page' : undefined}
            aria-label={badge ? translate('mobile.tabWithBadge', { label, badge: badge.title }) : label}
            title={badge?.title}
            onClick={() => onNavigate(id)}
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
