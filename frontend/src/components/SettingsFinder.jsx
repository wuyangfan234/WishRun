import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUpRight, CornerDownLeft, Search, X } from 'lucide-react'
import { createPortal } from 'react-dom'
import { t } from '../lib/i18n/index.js'
import { findSettings } from '../lib/settings-search.js'
import { imeGuardProps, isImeComposing } from '../lib/ime.js'
import { LAYER } from '../lib/phone-nav.js'
import { usePresence } from '../lib/motion.js'
import useBackLayer from './useBackLayer.js'
import useDialogFocus from './useDialogFocus.js'
import useBackdropDismiss from './useBackdropDismiss.js'

// The notifications and remote tabs fetch their controls on demand. Wait for
// the chosen row, cancel on navigation, and never focus a text field on a phone.
export function useSettingsJump(scrollRef, activeTab, onReveal) {
  const [jump, setJump] = useState(null)
  useEffect(() => {
    if (!jump) return
    if (jump.tab !== activeTab) { setJump(null); return }
    const scroller = scrollRef.current
    const panel = scroller.querySelector('[data-settings-panel]')
    if (!panel) return
    let frame, highlight, timer, focusTarget
    const cancel = () => setJump(null)
    const interrupts = ['wheel', 'pointerdown', 'touchstart', 'keydown']
    function reveal() {
      const item = jump.target ? panel.querySelector(`[data-testid="${jump.target}"]`) : panel
      if (!item?.getClientRects().length) return
      observer.disconnect()
      clearTimeout(timer)
      const row = item.closest('.ic-set-row') || item
      const head = row.querySelector('.ic-set-disclosure-head, .ic-set-section-head, h2')
      const target = head || row
      const revealGroup = row.matches('.ic-set-disclosure') && head?.getAttribute('aria-expanded') === 'false'
      if (revealGroup) head.click()
      frame = requestAnimationFrame(() => {
        if (!jump.target) scroller.scrollTop = 0
        else {
          highlight = target
          highlight.dataset.settingFound = 'true'
          target.scrollIntoView({ block: 'center', behavior: 'instant' })
          onReveal(target)
        }
        if (!target.hasAttribute('tabindex') && target.tabIndex < 0) {
          focusTarget = target
          target.tabIndex = -1
        }
        target.focus({ preventScroll: true })
        timer = setTimeout(cancel, 1700)
      })
    }
    const observer = new MutationObserver(reveal)
    observer.observe(panel, { childList: true, subtree: true })
    for (const type of interrupts) scroller.addEventListener(type, cancel, { passive: true })
    timer = setTimeout(cancel, 5000)
    reveal()
    return () => {
      observer.disconnect()
      for (const type of interrupts) scroller.removeEventListener(type, cancel)
      clearTimeout(timer)
      cancelAnimationFrame(frame)
      if (focusTarget) focusTarget.removeAttribute('tabindex')
      if (highlight) delete highlight.dataset.settingFound
    }
  }, [jump, activeTab, scrollRef, onReveal])
  return setJump
}

export function SettingsFindButton({ onClick, compact = false }) {
  const label = t('settings.find')
  return (
    <button type="button" className={`ic-set-find${compact ? ' is-compact' : ''}`} onClick={onClick}
      data-testid="settings-find" title={label} aria-label={label} aria-haspopup="dialog" aria-keyshortcuts="/">
      <Search size={16} aria-hidden="true" />
      {!compact && <><span>{label}</span><kbd className="ic-kbd" aria-hidden="true">/</kbd></>}
    </button>
  )
}

export default function SettingsFinder({ open, setOpen, phone, member, auth, icons, onChoose }) {
  const ref = useRef(null)
  const input = useRef(null)
  const listId = useId()
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const { mounted, closing, onAnimationEnd } = usePresence(open, 150, 'ic-modal-exit')
  const results = mounted ? findSettings(query, { member, phone, auth }) : []
  const active = Math.max(0, Math.min(cursor, results.length - 1))
  const activeId = results.length ? listId + '-' + active : undefined
  const close = () => setOpen(false)
  const backdrop = useBackdropDismiss(close)
  useDialogFocus(ref, { open, onEscape: close, cycleTab: true, bodySelector: '.ic-set-find-input' })
  useBackLayer(open, LAYER.dialog, close)

  useEffect(() => {
    if (mounted) return
    const shortcut = event => {
      if (event.defaultPrevented || isImeComposing(event) || event.key !== '/' || event.altKey || event.ctrlKey || event.metaKey
        || event.target?.isContentEditable || event.target?.closest?.('input, textarea, select, [role="textbox"]')
        || document.querySelector('[aria-modal="true"]')) return
      event.preventDefault()
      setOpen(true)
    }
    document.addEventListener('keydown', shortcut)
    return () => document.removeEventListener('keydown', shortcut)
  }, [mounted, setOpen])
  useLayoutEffect(() => {
    if (open) { setQuery(''); setCursor(0) }
  }, [open])
  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' })
  }, [activeId, query])
  if (!mounted) return null

  const choose = row => {
    if (!row || !open) return
    close()
    onChoose(row)
  }
  const navigate = event => {
    if (isImeComposing(event) || event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key === 'Enter') choose(results[active])
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (results.length) setCursor((active + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length)
    } else return
    event.preventDefault()
    event.stopPropagation()
  }
  return createPortal(
    <div className={`ic-backdrop ic-set-finder-layer${closing ? ' is-closing' : ''}`} inert={closing || undefined} {...backdrop}>
      <div role="dialog" aria-modal="true" aria-label={t('settings.find')} ref={ref}
        className={`ic-modal ic-set-finder${closing ? ' is-closing' : ''}`} data-testid="settings-finder"
        onAnimationEnd={onAnimationEnd}>
        <div className="ic-set-find-input">
          <Search size={18} aria-hidden="true" />
          <input ref={input} role="combobox" aria-expanded="true" aria-controls={listId} aria-autocomplete="list"
            aria-activedescendant={activeId} aria-label={t('settings.find')} autoComplete="off"
            placeholder={t('settings.findHint')} value={query} {...imeGuardProps(navigate)}
            onChange={event => { setQuery(event.target.value); setCursor(0) }} />
          {query && (
            <button type="button" className="ic-btn icon ghost sm" aria-label={t('settings.clearSearch')}
              onClick={() => { setQuery(''); setCursor(0); input.current?.focus() }}>
              <X size={14} />
            </button>
          )}
          <button className="ic-btn ghost sm" type="button" onClick={close}>{t('common.close')}</button>
        </div>
        <div className="ic-modal-body ic-set-find-results" id={listId} role="listbox" aria-label={t('settings.settingsSections')}>
          {results.map((row, i) => {
            const Icon = icons[row.tab]
            return (
              <div key={row.target || row.tab} role="option" id={listId + '-' + i} aria-selected={i === active}
                className="ic-set-find-item" data-setting={row.target || row.tab}
                onMouseDown={event => event.preventDefault()} onClick={() => choose(row)}
                onPointerMove={event => { if (event.pointerType === 'mouse' && i !== active) setCursor(i) }}>
                <Icon size={17} aria-hidden="true" />
                <span><strong>{row.label}</strong><small>{row.detail}</small></span>
                {i === active ? <CornerDownLeft size={14} aria-hidden="true" /> : <ArrowUpRight size={14} aria-hidden="true" />}
              </div>
            )
          })}
        </div>
        {!results.length && <div className="ic-set-find-empty" role="status">{t('settings.noSetting')}</div>}
        {!phone && results.length > 0 && (
          <div className="ic-set-find-foot">
            <span role="status">{t('settings.findCount', { count: results.length })}</span>
            <span>{t('commands.select')}</span>
            <span><CornerDownLeft size={13} aria-hidden="true" />{t('settings.findGo')}</span>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
