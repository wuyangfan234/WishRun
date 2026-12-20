import { t as translate } from './i18n/index.js'
// Global keyboard shortcuts shown in the ⌘/ cheat sheet. Each entry mirrors a handler that already exists
// (App.jsx ⌘K/⌘B/Esc, WorkbenchView ⌘⌥B/⌘⇧↵); keep this list and those handlers in sync.

export const SHORTCUTS = [
  { id: 'palette', keys: ['⌘', 'K'], get label() { return translate('shortcuts.searchWorkspaceCommands') } },
  { id: 'sidebar', keys: ['⌘', 'B'], get label() { return translate('shortcuts.toggleSidebar') } },
  { id: 'right-panel', keys: ['⌘', '⌥', 'B'], get label() { return translate('shortcuts.toggleRightPanel') } },
  { id: 'board-expand', keys: ['⌘', '⇧', '↵'], get label() { return translate('shortcuts.toggleFullBoard') } },
  { id: 'escape', keys: ['Esc'], get label() { return translate('shortcuts.closeDialogDrawerOrMenu') } },
  { id: 'shortcuts', keys: ['⌘', '/'], get label() { return translate('shortcuts.showKeyboardShortcuts') } },
]

export const DECK_SHORTCUTS = [
  { id: 'deck-toggle', keys: ['⌘', '⇧', 'D'], get label() { return translate('shortcuts.deckToggle') } },
  { id: 'deck-decide', keys: ['⌘', '1–4'], get label() { return translate('shortcuts.deckQuickDecide') } },
  { id: 'deck-switch', keys: ['⇧', '⌘', '[ / ]'], get label() { return translate('shortcuts.deckSwitchCard') } },
]

/** ⌘/ or Ctrl+/ (no Alt) opens the shortcut cheat sheet. */
export function matchesShortcutsKey(e) {
  if (!e || !(e.metaKey || e.ctrlKey) || e.altKey) return false
  return e.key === '/' || e.code === 'Slash'
}
