import { t as translate } from './i18n/index.js'
// Pure action builder and multi-token filter for the upgraded ⌘K CommandPalette.
import { formatEffortLabel, formatHarnessLabel } from './agent-avatar.js'
import { isHarnessInstalled } from './harness-matrix.js'
import { PALETTES, normalizePalette } from './theme.js'
import { formatModelDisplayName } from './workbench-ui.js'
import { topicCode, topicLocatorRank, topicSearchKeywords } from './topic-locator.js'

/**
 * Build interactive command items alongside remote workspace search results.
 * Items with `searchOnly: true` stay hidden on empty query to keep the initial popover focused.
 */
export function buildPaletteCommands({
  quickNav = [],
  projects = [],
  topics = [],
  activeProjectId = '',
  activeTopic = null,
  chiefAgent = null,
  harnesses = [],
  catalogModels = [],
  resolvedTheme = 'light',
  palette,
} = {}) {
  const actions = [
    {
      id: 'act:open-deck',
      group: translate('commands.quickActions'),
      kind: 'open-deck',
      label: translate('commands.openCardDeck'),
      subtitle: translate('commands.openCardDeckSub'),
      keywords: translate('commands.openCardDeckKeywords'),
    },
    {
      id: 'act:new-topic',
      group: translate('commands.quickActions'),
      kind: 'new-topic',
      label: translate('app.newLeadTopic'),
      subtitle: translate('commands.startAConversation'),
      keywords: translate('commands.newTopicChatCreate'),
    },
    {
      id: 'act:new-todo',
      group: translate('commands.quickActions'),
      kind: 'new-todo',
      label: translate('board.newCard'),
      subtitle: translate('commands.addATaskToThisProject'),
      keywords: translate('commands.newCardTodoTaskCreate'),
    },
    {
      id: 'act:new-project',
      group: translate('commands.quickActions'),
      kind: 'new-project',
      label: translate('project.create'),
      subtitle: translate('commands.linkALocalRepoCloneFrom'),
      keywords: translate('commands.newProjectRepoGitGithubWorkspace'),
    },
    {
      id: 'act:toggle-theme',
      group: translate('commands.quickActions'),
      kind: 'toggle-theme',
      label: resolvedTheme === 'dark' ? translate('commands.useLightTheme') : translate('commands.useDarkTheme'),
      subtitle: translate('commands.current', { value: resolvedTheme === 'dark' ? translate('settings.dark') : translate('settings.light') }),
      keywords: translate('commands.themeDarkLightAppearance'),
    },
    {
      id: 'act:refresh-harnesses',
      group: translate('commands.quickActions'),
      kind: 'refresh-harnesses',
      label: translate('commands.refreshLocalEnginesAndModels'),
      subtitle: translate('commands.rescanInstalledClisWithoutUsingTokens'),
      keywords: translate('commands.refreshScanCliHarnessAgentModel'),
    },
  ]

  for (const nav of quickNav) {
    actions.push({
      id: `nav:${nav.id}`,
      group: translate('commands.navigation'),
      kind: 'navigate',
      view: nav.view || nav.id,
      opts: nav.opts,
      label: nav.label,
      subtitle: '',
      keywords: `goto nav ${nav.id} ${nav.view || ''} ${nav.label} ${nav.keywords || ''}`,
    })
  }

  const liveTopics = (Array.isArray(topics) ? topics : []).filter(t => t && !t.archived)
  liveTopics.forEach((tp, idx) => {
    const isCur = activeTopic?.id === tp.id
    actions.push({
      id: `topic:${tp.id}`,
      group: translate('commands.switchTopic'),
      kind: 'select-topic',
      topicId: tp.id,
      label: tp.title || translate('app.untitledTopic'),
      // The number shows in the subtitle; keywords add t-70 / t70 / #70 / 70 and the topic id, so a topic can be
      // reached by number or by id (only the id when the kernel sends no number).
      subtitle: [topicCode(tp), isCur ? translate('commands.currentTopic') : ''].filter(Boolean).join(' · '),
      keywords: `${translate('commands.topicChat', { title: tp.title || '' })} ${topicSearchKeywords(tp)}`,
      topic: tp,
      searchOnly: idx >= 4,
    })
  })

  for (const p of Array.isArray(projects) ? projects : []) {
    if (!p) continue
    const name = p.displayName || p.name || p.id
    const isCur = activeProjectId === p.id
    actions.push({
      id: `project:${p.id}`,
      group: translate('commands.switchProject'),
      kind: 'select-project',
      projectId: p.id,
      label: translate('commands.switchProject2', { name }),
      subtitle: isCur ? translate('commands.currentProject') : (p.defaultBranch || ''),
      keywords: translate('commands.projectRepo', { name, name2: p.name || '' }),
      searchOnly: true,
    })
  }

  if (activeTopic) {
    const seen = new Set()
    const configs = Array.isArray(chiefAgent?.modelConfigs) ? chiefAgent.modelConfigs : []
    for (const c of configs) {
      if (!c?.id) continue
      const hLabel = formatHarnessLabel(c.harness, harnesses)
      const short = formatModelDisplayName(c.model) || translate('agents.defaultModel', { value: hLabel })
      if (c.model) seen.add(`${c.harness}\0${c.model}`)
      actions.push({
        id: `model:preset:${c.id}`,
        group: translate('models.changeModel'),
        kind: 'select-model',
        source: 'preset',
        configId: c.id,
        harness: c.harness,
        model: c.model || '',
        short,
        effort: c.effort || '',
        label: translate('commands.model', { short }),
        subtitle: `${translate('commands.preset', { hLabel })} · ${formatEffortLabel(c.effort)}`,
        keywords: translate('commands.modelSwitch', { short, model: c.model || '', harness: c.harness, hLabel }),
        searchOnly: true,
      })
    }
    const hasHarnessList = Array.isArray(harnesses) && harnesses.length > 0
    const installedIds = new Set(hasHarnessList ? harnesses.filter(isHarnessInstalled).map(h => h.id) : [])
    for (const m of Array.isArray(catalogModels) ? catalogModels : []) {
      if (!m?.id || !m?.harness) continue
      if (hasHarnessList && !installedIds.has(m.harness)) continue
      const key = `${m.harness}\0${m.id}`
      if (seen.has(key)) continue
      seen.add(key)
      const hLabel = formatHarnessLabel(m.harness, harnesses)
      const short = formatModelDisplayName(m.id) || m.name || m.id
      actions.push({
        id: `model:catalog:${m.harness}:${m.id}`,
        group: translate('models.changeModel'),
        kind: 'select-model',
        source: 'catalog',
        harness: m.harness,
        model: m.id,
        provider: m.provider || '',
        short,
        effort: '',
        label: translate('commands.model', { short }),
        subtitle: hLabel,
        keywords: translate('commands.modelSwitch2', { short, id: m.id, name: m.name || '', provider: m.provider || '', harness: m.harness, hLabel }),
        searchOnly: true,
      })
    }
  }

  const activePal = normalizePalette(palette)
  for (const p of PALETTES) {
    actions.push({
      id: `palette:${p.id}`,
      group: translate('settings.colorPalette'),
      kind: 'set-palette',
      paletteId: p.id,
      paletteLabel: p.label,
      label: translate('commands.palette', { label: p.label }),
      subtitle: activePal === p.id ? translate('guide.current') : (p.note || ''),
      keywords: translate('commands.paletteColorTheme', { id: p.id, label: p.label, note: p.note || '', source: p.source || '' }),
      searchOnly: true,
    })
  }

  return actions
}

export function filterPaletteCommands(actions = [], query = '', { limit = 24 } = {}) {
  const list = Array.isArray(actions) ? actions : []
  const q = String(query || '').trim().toLowerCase()
  if (!q) return list.filter(a => !a.searchOnly)
  const tokens = q.split(/\s+/).filter(Boolean)
  const hits = list.filter(a => {
    const hay = `${a.label || ''} ${a.subtitle || ''} ${a.group || ''} ${a.keywords || ''}`.toLowerCase()
    return tokens.every(w => hay.includes(w))
  })
  // An exact number / topic-id hit goes first, so 「70」 is not pushed out by T-170 or a title that contains 70.
  const rank = a => (a.kind === 'select-topic' && a.topic ? topicLocatorRank(a.topic, q) : 0)
  const ranked = hits.map((a, i) => ({ a, i, r: rank(a) })).sort((x, y) => (y.r - x.r) || (x.i - y.i)).map(x => x.a)
  return ranked.slice(0, limit)
}

export function groupPaletteCommands(actions = []) {
  const map = new Map()
  for (const item of Array.isArray(actions) ? actions : []) {
    const g = item.group || translate('commands.commands')
    if (!map.has(g)) map.set(g, { group: g, items: [] })
    map.get(g).items.push(item)
  }
  return [...map.values()]
}
