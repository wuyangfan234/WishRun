import { t, tZh } from './i18n/index.js'
import en from './i18n/en.js'
import { PALETTES } from './theme.js'
import { settingsTabs, SETTINGS_ADVANCED_TAB } from './settings-view.js'

// Search labels and navigation targets only. No requests, account data, input
// values, repository names or notification tokens ever enter this index.
export function findSettings(query, { member, phone, auth } = {}) {
  const tabs = member ? settingsTabs(true) : [...settingsTabs(false), SETTINGS_ADVANCED_TAB]
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const rows = tabs.map(({ id, label, desc }) => ({ tab: id, label, detail: desc, search: desc }))
  if (!words.length) return rows
  function group(tab, entries) {
    const detail = tabs.find(entry => entry.id === tab).label
    for (const [key, target, ...related] of entries.filter(Boolean)) {
      const search = [key, ...related].flatMap(k => [tZh(k), en[k]]).join(' ')
      rows.push({ tab, label: t(key), detail, target, search })
    }
  }

  group('general', [
    ['locale.label', 'locale-zh'],
    ['settings.theme', 'theme-system', 'settings.system', 'settings.light', 'settings.dark', 'settings.findTheme'],
    // Follow the displayed palette names in both locales. Legacy names stay searchable via findPalette.
    ['settings.colorPalette', 'settings-palette-row', 'settings.findPalette', ...PALETTES.map(({ id }) => `theme.${id}`)],
    !phone && ['settings.sidebarMotion', 'sidebar-motion', 'settings.resetSidebarWidth'],
    !phone && ['settings.displayScale', 'settings-ui-scale-row', 'settings.displayScaleReset'],
  ])
  group('projects', [['settings.projectsTab', 'settings-projects-list', 'project.create']])
  if (auth) group('security', [[member ? 'account.mine' : 'settings.loginProtection', 'settings-auth', 'settings.newPassword', 'login.username']])
  if (!member) {
    group('general', [
      ['updates.title', 'settings-updates'],
      ['settings.enableAutoForNewTopics', 'switch-new-topic-autopilot-default'],
      ['settings.chiefVisualBlocks', 'switch-chief-visual-blocks'],
      ['settings.onboardingSection', 'settings-onboarding-section'],
      ['settings.inAppAlerts', 'switch-notify-popup', 'settings.notifications'],
      ['settings.sound', 'switch-notify-sound', 'settings.notifications'],
      ['settings.desktopNotifications', 'switch-notify-browser'],
    ])
    group('agents', [
      ['settings.defaultLead', 'select-chief-agent'],
      ['settings.defaultEngine', 'select-default-harness'],
      ['settings.rolesModelFallbacks', 'settings-open-agents'],
      ['settings.installedEngines', 'settings-installed-harnesses'],
      ['settings.leadInstructions', 'settings-charter-group', 'settings.standingInstructions'],
    ])
    group('projects', [['settings.defaultCloneDirectory', 'input-default-clone-root', 'settings.defaultDestinationForGithubImports']])
    group('memory', [
      ['memory.records', 'settings-tidy-memories', 'memory.tidyHint'],
      ['proposal.policy', 'proposal-policy'],
    ])
    group('notifications', [
      ['push.events', 'push-settings'],
      ['push.feishu', 'push-channel-feishu'],
      ['push.serverchan', 'push-channel-serverchan'],
      ['push.quiet', 'push-quiet'],
    ])
    group('remote', [
      ['remote.cloud', 'remote-cloud'], ['remote.external', 'remote-external'],
      ['remote.lan', 'remote-network'], ['remote.rules', 'remote-rules', 'settings.allowedDomains'],
    ])
    group('security', [
      auth && ['account.others', 'settings-accounts'],
      ['settings.dataRetention', 'input-retention-days', 'settings.cleanNow'],
      ['settings.archiveIdleTopics', 'switch-topic-auto-archive', 'settings.archiveAfterDays'],
    ])
    group('diagnostics', [
      ['nav.quota', 'settings-quota-summary'],
      ['settings.limitsSafeguards', 'settings-advanced-thresholds'],
      ['settings.concurrentBuilds', 'input-max-concurrent-builds'],
      ['settings.contextWarning', 'input-context-warn-percent'],
      ['settings.leadReplyCharacterLimit', 'input-chief-reply-max-chars'],
      ['settings.defaultTestTimeout', 'input-test-gate-timeout-sec'],
      ['settings.memoryInjection', 'switch-memory-enabled'],
      ['settings.confirmUnreviewedMerges', 'switch-confirm-unreviewed-merge'],
      ['settings.stallRecovery', 'switch-build-stall-watchdog', 'settings.stallWarningThreshold', 'settings.autoRestartThreshold'],
      ['settings.engineCapabilities', 'row-harness-matrix'],
      ['settings.storageLoad', 'settings-storage-group', 'settings.advStorageEyebrow'],
      ['settings.advNavDiagnostics', 'adv-section-diagnostics', 'settings.environmentChecksWakeLog'],
    ])
  }
  const rank = row => {
    const label = row.label.toLowerCase()
    const text = [row.label, row.detail, row.search].join(' ').toLowerCase()
    if (!words.every(word => text.includes(word))) return 0
    if (label === words.join(' ')) return 4
    if (words.every(word => label.includes(word))) return 3
    return words.every(word => row.search.toLowerCase().includes(word)) ? 2 : 1
  }
  return rows.filter(rank).sort((a, b) => rank(b) - rank(a))
}
