import { t as translate } from '../lib/i18n/index.js'
import React, { useRef } from 'react'
import { Folders, LogOut, X } from 'lucide-react'
import { usePresence } from '../lib/motion.js'
import { LAYER, countLabel } from '../lib/phone-nav.js'
import {
  LampMoonIcon, LampSunIcon, OrbitBoardIcon, OrbitInboxIcon, OrbitSearchIcon, OrbitTopicIcon,
} from './Icons.jsx'
import LanguageSwitch from './LanguageSwitch.jsx'
import useBackLayer from './useBackLayer.js'
import useDialogFocus from './useDialogFocus.js'

/**
 * #423 更多: every page and action of the phone that has no tab of its own, one tap behind the last tab. Choosing
 * something closes the sheet first; appearance and language stay open to show the result.
 */
export default function MobileMoreSheet({
  open, onClose, pages, view, pendingCount,
  onNavigate, onOpenProjects, onOpenDeck, onOpenSearch, onCreateTopic, onCreateTodo,
  dark, onToggleTheme, username, onLogout,
}) {
  const ref = useRef(null)
  const { mounted, closing, onAnimationEnd } = usePresence(open, 180, 'ic-more-exit')
  useDialogFocus(ref, { open, onEscape: onClose, bodySelector: '' })
  useBackLayer(open, LAYER.sheet, onClose)
  if (!mounted) return null

  const then = action => () => {
    onClose()
    action()
  }
  const tile = ({ id, label, icon: Icon, onClick, count = 0, current = false }) => (
    <button key={id} type="button" className="ic-more-tile" onClick={then(onClick)} data-testid={`more-${id}`}
      aria-label={count > 0 ? translate('mobile.tabWithBadge', { label, badge: translate('approvalInbox.decisionsNeeded', { count }) }) : undefined}
      data-current={current || undefined}>
      <span className="ic-more-tile-icon">
        <Icon size={22} strokeWidth={1.6} aria-hidden="true" />
        {count > 0 && <span className="ic-tabbar-badge is-warn">{countLabel(count)}</span>}
      </span>
      <span>{label}</span>
    </button>
  )

  return (
    <div className={`ic-more-layer${closing ? ' is-closing' : ''}`} data-presence={closing ? 'closing' : 'open'} inert={closing ? true : undefined}>
      <div className="ic-more-scrim" onClick={onClose} aria-hidden="true" data-testid="more-scrim" />
      <div ref={ref} className="ic-more-sheet" role="dialog" aria-modal="true" aria-label={translate('mobile.more')}
        onAnimationEnd={onAnimationEnd} data-testid="more-sheet">
        <div className="ic-more-head">
          <h2>{translate('mobile.more')}</h2>
          <button type="button" className="ic-btn icon ghost" onClick={onClose} aria-label={translate('common.close')} data-testid="more-close">
            <X size={18} strokeWidth={1.8} />
          </button>
        </div>
        <div className="ic-more-grid">
          {tile({ id: 'deck', label: translate('approvalInbox.pending'), icon: OrbitInboxIcon, onClick: onOpenDeck, count: pendingCount })}
          {tile({ id: 'search', label: translate('app.searchWorkspace'), icon: OrbitSearchIcon, onClick: onOpenSearch })}
          {tile({ id: 'new-topic', label: translate('sidebar.newTopic'), icon: OrbitTopicIcon, onClick: onCreateTopic })}
          {tile({ id: 'new-todo', label: translate('board.newCard'), icon: OrbitBoardIcon, onClick: onCreateTodo })}
          {pages.map(({ id, label, icon }) => tile({ id, label, icon, onClick: () => onNavigate(id), current: id === view }))}
          {tile({ id: 'projects', label: translate('mobile.projects'), icon: Folders, onClick: onOpenProjects })}
        </div>
        <div className="ic-more-list">
          <div className="ic-more-row">
            <span>{translate('mobile.language')}</span>
            <LanguageSwitch />
          </div>
          <button type="button" className="ic-more-row" onClick={onToggleTheme} data-testid="more-theme">
            <span>{dark ? translate('app.useLightTheme') : translate('app.useDarkTheme')}</span>
            {dark ? <LampSunIcon size={19} strokeWidth={1.65} /> : <LampMoonIcon size={19} strokeWidth={1.65} />}
          </button>
          {username && (
            <button type="button" className="ic-more-row" onClick={then(onLogout)} data-testid="more-logout">
              <span>{translate('app.signOut2', { username })}</span>
              <LogOut size={18} strokeWidth={1.7} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
