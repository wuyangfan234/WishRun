import { t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useRef } from 'react'
import { Keyboard, X } from 'lucide-react'
import { DECK_SHORTCUTS, SHORTCUTS } from '../lib/shortcuts.js'
import { usePresence } from '../lib/motion.js'

/** ⌘/ cheat sheet of the global shortcuts. Esc or the backdrop closes it. */
export default function ShortcutsDialog({ open, onClose }) {
  const closeRef = useRef(null)
  const { mounted, closing, onAnimationEnd } = usePresence(open, 150, 'ic-modal-exit')

  useEffect(() => {
    if (!open) return undefined
    closeRef.current?.focus()
    const onKey = e => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        onClose?.()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, onClose])

  if (!mounted) return null
  return (
    <div
      className={`ic-backdrop ic-confirm-backdrop${closing ? ' is-closing' : ''}`}
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      onClick={e => {
        e.stopPropagation()
        onClose?.()
      }}
    >
      <div
        className={`ic-modal ic-shortcuts${closing ? ' is-closing' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={translate('app.keyboardShortcuts')}
        data-testid="shortcuts-dialog"
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
        onClick={e => e.stopPropagation()}
      >
        <div className="ic-modal-head">
          <div className="ic-modal-title">
            <Keyboard size={16} strokeWidth={1.7} />
            <span>{translate('shortcutsDialog.shortcuts')}</span>
          </div>
          <button type="button" ref={closeRef} className="ic-btn icon ghost" onClick={onClose} aria-label={translate('shortcutsDialog.closeShortcuts')}>
            <X size={16} />
          </button>
        </div>
        <div className="ic-shortcuts-list">
          {SHORTCUTS.map(s => (
            <div key={s.id} className="ic-shortcut-row" data-testid={`shortcut-${s.id}`}>
              <span className="ic-shortcut-label">{s.label}</span>
              <span className="ic-shortcut-keys">
                {s.keys.map((k, i) => <kbd key={i} className="ic-kbd">{k}</kbd>)}
              </span>
            </div>
          ))}
        </div>
        <div className="ic-shortcuts-section-title">{translate('shortcutsDialog.deckSection')}</div>
        <div className="ic-shortcuts-list">
          {DECK_SHORTCUTS.map(s => (
            <div key={s.id} className="ic-shortcut-row" data-testid={`shortcut-${s.id}`}>
              <span className="ic-shortcut-label">{s.label}</span>
              <span className="ic-shortcut-keys">
                {s.keys.map((k, i) => <kbd key={i} className="ic-kbd">{k}</kbd>)}
              </span>
            </div>
          ))}
        </div>
        <div className="ic-shortcuts-foot">{translate('shortcutsDialog.onWindowsLinuxUseCtrlFor')}</div>
      </div>
    </div>
  )
}
