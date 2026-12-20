import { localeTag, t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Code2,
  Cpu,
  FolderGit2,
  Layers,
  MessageSquarePlus,
  RefreshCw,
  X,
} from 'lucide-react'
import {
  LampMoonIcon,
  LampSunIcon,
  OrbitBoardIcon,
  OrbitKnowledgeIcon,
  OrbitPaletteIcon,
  OrbitPlusIcon,
  OrbitSearchIcon,
  OrbitSparkIcon,
  OrbitTopicIcon,
} from './Icons.jsx'
import { usePresence } from '../lib/motion.js'
import { PHASE_META, rpc } from '../lib/api.js'
import { buildPaletteCommands, filterPaletteCommands, groupPaletteCommands } from '../lib/command-palette.js'
import { imeGuardProps } from '../lib/ime.js'
import { topicCode } from '../lib/topic-locator.js'
import { LoadingSproutIllustration, NoSearchIllustration } from './BrandIllustrations.jsx'
import ProjectAvatar from './ProjectAvatar.jsx'

const QUICK_NAV = [
  { id: 'workbench', view: 'workbench', get label() { return translate('commands.goToWorkbenchChatBoard') }, keywords: 'home chat board' },
  { id: 'agents', view: 'agents', get label() { return translate('commands.manageAgentTeam') }, keywords: 'team role' },
  { id: 'schedules', view: 'schedules', get label() { return translate('commands.goToSchedules') }, keywords: 'cron timer' },
  { id: 'knowledge', view: 'knowledge', get label() { return translate('commands.goToKnowledge') }, keywords: 'docs memory' },
  { id: 'quota', view: 'quota', get label() { return translate('commands.goToQuotaUsage') } },
  { id: 'settings', view: 'settings', opts: { tab: 'general' }, get label() { return translate('commands.settingsGeneral') }, keywords: 'preferences' },
  { id: 'settings-agents', view: 'settings', opts: { tab: 'agents' }, get label() { return translate('commands.settingsAgentsEngines') }, keywords: 'chief cli charter harness' },
  { id: 'settings-projects', view: 'settings', opts: { tab: 'projects' }, get label() { return translate('commands.settingsProjects') }, keywords: 'repo git clone' },
  { id: 'settings-security', view: 'settings', opts: { tab: 'security' }, get label() { return translate('commands.settingsSecurityData') }, keywords: 'auth password host retention' },
  { id: 'settings-diagnostics', view: 'settings', opts: { tab: 'diagnostics' }, get label() { return translate('commands.settingsAdvancedDiagnostics') }, keywords: 'runtime storage logs' },
]

function actionIcon(item, resolvedTheme, projectsById) {
  switch (item.kind) {
    case 'open-deck': return <Layers size={14} />
    case 'new-topic': return <MessageSquarePlus size={14} />
    case 'new-todo': return <OrbitPlusIcon size={14} />
    case 'new-project': return <FolderGit2 size={14} />
    case 'toggle-theme': return resolvedTheme === 'dark' ? <LampSunIcon size={14} /> : <LampMoonIcon size={14} />
    case 'refresh-harnesses': return <RefreshCw size={14} />
    case 'select-topic': return <OrbitTopicIcon size={14} />
    case 'select-project': {
      const p = projectsById?.get(item.projectId)
      return p ? <ProjectAvatar project={p} size={16} /> : <FolderGit2 size={14} />
    }
    case 'select-model': return <Cpu size={14} />
    case 'set-palette': return <OrbitPaletteIcon size={14} />
    default: return null
  }
}

export default function CommandPalette({
  open,
  projectId = '',
  projects = [],
  topics = [],
  activeTopic = null,
  chiefAgent = null,
  harnesses = [],
  resolvedTheme = 'light',
  palette,
  onClose,
  onSelectTodo,
  onSelectTopic,
  onSelectProject,
  onCreateTopic,
  onOpenDeck,
  onOpenCreateTodo,
  onAddProject,
  onSelectModel,
  onToggleTheme,
  onChangePalette,
  onRefreshHarnesses,
  onNavigate,
}) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState(null)
  const [loading, setLoading] = useState(false)
  const [catalogModels, setCatalogModels] = useState([])
  const [cursor, setCursor] = useState(0)
  const inputRef = useRef(null)
  const itemRefs = useRef([])
  const { mounted, closing, onAnimationEnd } = usePresence(open, 150, 'ic-modal-exit')

  useEffect(() => {
    if (!open) return
    setQuery('')
    setResults(null)
    setCursor(0)
    setTimeout(() => inputRef.current?.focus(), 20)
    rpc('get-model-catalog', {})
      .then(res => setCatalogModels(Array.isArray(res?.models) ? res.models : []))
      .catch(() => {})
  }, [open])

  useEffect(() => {
    if (!open) return undefined
    const q = query.trim()
    if (!q) {
      setResults(null)
      setLoading(false)
      return undefined
    }
    let cancelled = false
    const timer = setTimeout(async () => {
      setLoading(true)
      try {
        const res = await rpc('search-workspace', { query: q, projectId, limit: 12 })
        if (!cancelled) setResults(res)
      } catch {
        if (!cancelled) setResults({ todos: [], topics: [], memories: [], documents: [], code: [] })
      } finally {
        if (!cancelled) setLoading(false)
      }
    }, 180)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [open, query, projectId])

  const projectsById = useMemo(() => new Map(projects.map(p => [p.id, p])), [projects])

  const commandGroups = useMemo(() => {
    const all = buildPaletteCommands({
      quickNav: QUICK_NAV,
      projects,
      topics,
      activeProjectId: projectId,
      activeTopic,
      chiefAgent,
      harnesses,
      catalogModels,
      resolvedTheme,
      palette,
    })
    return groupPaletteCommands(filterPaletteCommands(all, query, { limit: 14 }))
  }, [localeTag(), projects, topics, projectId, activeTopic, chiefAgent, harnesses, catalogModels, resolvedTheme, palette, query])

  const runAction = item => {
    if (!item) return
    switch (item.kind) {
      case 'open-deck': onOpenDeck?.(); break
      case 'new-topic': onCreateTopic?.(); break
      case 'new-todo': onOpenCreateTodo?.(); break
      case 'new-project': onAddProject?.(); break
      case 'toggle-theme': onToggleTheme?.(); break
      case 'refresh-harnesses': onRefreshHarnesses?.(); break
      case 'select-topic': onSelectTopic?.(item.topicId); break
      case 'select-project': onSelectProject?.(item.projectId); break
      case 'select-model': onSelectModel?.(item); break
      case 'set-palette': onChangePalette?.(item.paletteId, item.paletteLabel); break
      case 'navigate': onNavigate?.(item.view, item.opts); break
      case 'todo-hit': onSelectTodo?.(item.todoId); break
      default: break
    }
    onClose?.()
  }

  const selectableItems = useMemo(() => {
    const flat = commandGroups.flatMap(g => g.items)
    if (query.trim() && results) {
      for (const t of results.todos || []) flat.push({ id: `hit:todo:${t.id}`, kind: 'todo-hit', todoId: t.id })
      for (const tp of results.topics || []) flat.push({ id: `hit:topic:${tp.id}`, kind: 'select-topic', topicId: tp.id })
      for (const doc of results.documents || []) flat.push({ id: `hit:doc:${doc.id}`, kind: 'navigate', view: 'knowledge', opts: { tab: 'documents', id: doc.id } })
      for (const m of results.memories || []) flat.push({ id: `hit:mem:${m.id}`, kind: 'navigate', view: 'knowledge', opts: { tab: 'memories', id: m.id } })
    }
    return flat
  }, [commandGroups, query, results])

  useEffect(() => {
    setCursor(0)
  }, [query, selectableItems.length])

  useEffect(() => {
    if (!open) return
    itemRefs.current[cursor]?.scrollIntoView?.({ block: 'nearest' })
  }, [cursor, open])

  if (!mounted) return null

  const onKeyDown = e => {
    if (e.nativeEvent?.isComposing) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose?.()
      return
    }
    if (e.key === 'ArrowDown' && selectableItems.length > 0) {
      e.preventDefault()
      setCursor(i => (i + 1) % selectableItems.length)
      return
    }
    if (e.key === 'ArrowUp' && selectableItems.length > 0) {
      e.preventDefault()
      setCursor(i => (i - 1 + selectableItems.length) % selectableItems.length)
      return
    }
    if (e.key === 'Enter' && selectableItems[cursor]) {
      e.preventDefault()
      runAction(selectableItems[cursor])
    }
  }

  const remoteHits = results
    ? (results.todos?.length || 0)
      + (results.topics?.length || 0)
      + (results.documents?.length || 0)
      + (results.memories?.length || 0)
      + (results.code?.length || 0)
    : 0
  const hasCommands = commandGroups.length > 0
  itemRefs.current = []
  let idxCounter = -1

  return (
    <div
      className={`ic-backdrop${closing ? ' is-closing' : ''}`}
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      onClick={onClose}
      data-testid="command-palette-backdrop"
    >
      <div
        className={`ic-modal ic-cmd-modal${closing ? ' is-closing' : ''}`}
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
        role="dialog"
        aria-modal="true"
        aria-label={translate('commands.commandsSearch')}
        data-testid="command-palette"
        onClick={e => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <div className="ic-modal-head" style={{ padding: '12px 16px' }}>
          <div className="ic-input-row" style={{ flex: 1 }}>
            <OrbitSearchIcon size={16} style={{ color: 'var(--ic-text-muted)', flexShrink: 0 }} />
            <input
              ref={inputRef}
              className="ic-input"
              style={{ border: 'none', boxShadow: 'none', padding: '4px 6px' }}
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder={translate('commands.searchTopicsCardsOrCodeRun')}
              data-testid="command-palette-input"
              {...imeGuardProps()}
            />
          </div>
          <button type="button" className="ic-btn icon ghost" onClick={onClose} aria-label={translate('common.close')}>
            <X size={16} />
          </button>
        </div>

        <div className="ic-modal-body ic-cmd-body">
          {commandGroups.map(g => (
            <div key={g.group} className="ic-nav-section">
              <div className="ic-section-head">{g.group}</div>
              {g.items.map(item => {
                idxCounter += 1
                const i = idxCounter
                const active = i === cursor
                return (
                  <button
                    key={item.id}
                    ref={el => { itemRefs.current[i] = el }}
                    type="button"
                    className={`ic-nav-item ic-cmd-item${active ? ' is-selected' : ''}`}
                    onMouseEnter={() => setCursor(i)}
                    onClick={() => runAction(item)}
                  >
                    <span className="ic-nav-item-left">
                      {actionIcon(item, resolvedTheme, projectsById)}
                      <span className="ic-nav-item-label">{item.label}</span>
                    </span>
                    <span className="ic-cmd-item-right">
                      {item.subtitle && <span className="ic-hint">{item.subtitle}</span>}
                      {active && <span className="ic-kbd">↵</span>}
                    </span>
                  </button>
                )
              })}
            </div>
          ))}

          {query.trim() && loading && !hasCommands && (
            <div className="ic-empty">
              <LoadingSproutIllustration size={52} />
              <div>{translate('commands.searchingWorkspace')}</div>
            </div>
          )}

          {query.trim() && !loading && !hasCommands && remoteHits === 0 && (
            <div className="ic-empty">
              <NoSearchIllustration size={54} />
              <div>{translate('commands.noResultsFor')}{query.trim()}{translate('search.noMatchesEnd')}</div>
            </div>
          )}

          {query.trim() && results && (
            <>
              {results.todos?.length > 0 && (
                <div className="ic-nav-section">
                  <div className="ic-section-head">{translate('commands.cards')}{results.todos.length})</div>
                  {results.todos.map(t => {
                    idxCounter += 1
                    const i = idxCounter
                    return (
                      <button
                        key={t.id}
                        ref={el => { itemRefs.current[i] = el }}
                        type="button"
                        className={`ic-nav-item ic-cmd-item${i === cursor ? ' is-selected' : ''}`}
                        onMouseEnter={() => setCursor(i)}
                        onClick={() => runAction({ kind: 'todo-hit', todoId: t.id })}
                      >
                        <span className="ic-nav-item-left">
                          <OrbitBoardIcon size={14} />
                          <span className="ic-nav-item-label">#{t.number} {t.title}</span>
                        </span>
                        <span className={`ic-badge ${PHASE_META[t.phase]?.tone || ''}`}>
                          {PHASE_META[t.phase]?.label || t.phase}
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}

              {results.topics?.length > 0 && (
                <div className="ic-nav-section">
                  <div className="ic-section-head">{translate('commands.topics')}{results.topics.length})</div>
                  {results.topics.map(tp => {
                    idxCounter += 1
                    const i = idxCounter
                    return (
                      <button
                        key={tp.id}
                        ref={el => { itemRefs.current[i] = el }}
                        type="button"
                        className={`ic-nav-item ic-cmd-item${i === cursor ? ' is-selected' : ''}`}
                        onMouseEnter={() => setCursor(i)}
                        onClick={() => runAction({ kind: 'select-topic', topicId: tp.id })}
                        data-testid={`cmd-topic-hit-${tp.id}`}
                      >
                        <span className="ic-nav-item-left">
                          <OrbitTopicIcon size={14} />
                          {topicCode(tp) && <span className="ic-topic-code">{topicCode(tp)}</span>}
                          <span className="ic-nav-item-label">{tp.title}</span>
                        </span>
                        {tp.archived && <span className="ic-badge">{translate('topicLocator.paletteArchived')}</span>}
                      </button>
                    )
                  })}
                </div>
              )}

              {results.documents?.length > 0 && (
                <div className="ic-nav-section">
                  <div className="ic-section-head">{translate('commands.documents')}{results.documents.length})</div>
                  {results.documents.map(doc => {
                    idxCounter += 1
                    const i = idxCounter
                    return (
                      <button
                        key={doc.id}
                        ref={el => { itemRefs.current[i] = el }}
                        type="button"
                        className={`ic-nav-item ic-cmd-item${i === cursor ? ' is-selected' : ''}`}
                        onMouseEnter={() => setCursor(i)}
                        onClick={() => runAction({ kind: 'navigate', view: 'knowledge', opts: { tab: 'documents', id: doc.id } })}
                      >
                        <span className="ic-nav-item-left">
                          <OrbitKnowledgeIcon size={14} />
                          <span className="ic-nav-item-label">{doc.title}</span>
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}

              {results.memories?.length > 0 && (
                <div className="ic-nav-section">
                  <div className="ic-section-head">{translate('commands.memories')}{results.memories.length})</div>
                  {results.memories.map(m => {
                    idxCounter += 1
                    const i = idxCounter
                    return (
                      <button
                        key={m.id}
                        ref={el => { itemRefs.current[i] = el }}
                        type="button"
                        className={`ic-nav-item ic-cmd-item${i === cursor ? ' is-selected' : ''}`}
                        onMouseEnter={() => setCursor(i)}
                        onClick={() => runAction({ kind: 'navigate', view: 'knowledge', opts: { tab: 'memories', id: m.id } })}
                      >
                        <span className="ic-nav-item-left">
                          <OrbitSparkIcon size={14} />
                          <span className="ic-nav-item-label">{m.title}</span>
                        </span>
                        <span className="ic-badge">{m.category}</span>
                      </button>
                    )
                  })}
                </div>
              )}

              {results.code?.length > 0 && (
                <div className="ic-nav-section">
                  <div className="ic-section-head">{translate('commands.repositoryMatches')}{results.code.length})</div>
                  {results.code.map((hit, idx) => (
                    <div key={`${hit.path}:${hit.line}:${idx}`} className="ic-queue-item">
                      <span className="ic-row" style={{ minWidth: 0, flex: 1 }}>
                        <Code2 size={14} style={{ flexShrink: 0, color: 'var(--ic-accent)' }} />
                        <span className="ic-mono" style={{ fontSize: '12px', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {hit.path}:{hit.line} — {hit.text}
                        </span>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        <div className="ic-cmd-foot ic-hint">
          <span>{translate('commands.select')}</span>
          <span>{translate('commands.run')}</span>
          <span>{translate('commands.escClose')}</span>
          {query.trim() && loading && <span className="ic-spacer" />}
          {query.trim() && loading && <span>{translate('commands.searchingWorkspace2')}</span>}
        </div>
      </div>
    </div>
  )
}
