import React, { useEffect, useState } from 'react'
import { Choice, projectOption } from './FormChoice.jsx'
import { BookOpen, Plus, RefreshCw } from 'lucide-react'
import { useMemoryTidy } from './MemoryTidy.jsx'
import MemoryProposals from './MemoryProposals.jsx'
import { t } from '../lib/i18n/index.js'
import { rpc, formatShanghaiTime } from '../lib/api.js'
import { memoryOwnerKey, resolveMemoryOwner, paginate } from '../lib/kb-governance.js'
import { MEMORY_CATEGORY_LABEL, memoryCategoryOptions, memoryConflictMap, memoryWarning, workerMemory } from '../lib/knowledge-view.js'
import { memoryContentLimit } from '../../../src/shared/memory-budget.mjs'
import KbPager from './KbPager.jsx'
import useHoldPage, { isChanged } from './useHoldPage.js'

const statuses = {
  approved: 'knowledge.active', pending: 'knowledge.pending',
  rejected: 'knowledge.rejected', archived: 'common.archived',
}
const roles = {
  chief: 'memory.chief', builder: 'memory.builder', reviewer: 'memory.reviewer',
  custom: 'memory.custom', system: 'memory.system', user: 'memory.user', legacy: 'memory.legacy',
}

function statusLabel(memory) {
  const status = memory.archivedAt ? 'archived' : memory.status
  return t(Object.hasOwn(statuses, status) ? statuses[status] : 'common.unknown')
}

function Editor({ initial, onSave, cancel, busy }) {
  const [form, set] = useState(initial)
  useHoldPage(`memory-editor:${initial.id || 'new'}`, isChanged(form, initial)) // #481 see AuthSection in SettingsView
  const limit = memoryContentLimit(form)
  const field = name => ({ value: form[name], onChange: e => set({ ...form, [name]: e.target.value }) })
  return (
    <form className="ic-set-list ic-memory-editor" onSubmit={e => { e.preventDefault(); onSave(form) }}>
      <div className="ic-memory-tools">
        <input className="ic-input" aria-label={t('knowledge.title')} placeholder={t('knowledge.title')} required maxLength={160} {...field('title')} />
        <Choice aria-label={t('knowledge.category')} value={form.category} onChange={category => set({ ...form, category })}
          options={Object.entries(MEMORY_CATEGORY_LABEL).map(([value, label]) => ({ value, label }))} />
      </div>
      <textarea className="ic-textarea" aria-label={t('knowledge.content')} placeholder={t('knowledge.content')} required rows={6} maxLength={limit} {...field('content')} />
      <div className="ic-memory-tools">
        <small className="ic-hint">{form.content.length} / {limit}</small>
        <button className="ic-btn sm" type="button" onClick={cancel}>{t('common.cancel')}</button>
        <button className="ic-btn primary sm" disabled={busy || form.content.length > limit} type="submit">{t('common.save')}</button>
      </div>
    </form>
  )
}

function Digest({ item }) {
  return (
    <details>
      <summary>{formatShanghaiTime(item.createdAt)} · {t('memory.summary', {
        added: item.added.count, merged: item.merged.count, archived: item.archived.count,
      })}</summary>
      <div className="ic-hint">{item.actor}</div>
      {['added', 'merged', 'archived'].map(k => item[k].count > 0 &&
        <div key={k}>{t(`memory.${k}`)} · {item[k].ids.join(', ')}</div>)}
    </details>
  )
}

export default function MemorySettings({ state, activeProject, tidyScope, onOpenMemories, notify, onStateUpdated, Switch }) {
  const { projects = [], agents = [] } = state
  const [projectId, setProject] = useState('')
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('')
  const [category, setCategory] = useState('')
  const [editing, setEditing] = useState(null)
  const [data, setData] = useState(null)
  const [revision, reload] = useState(0)
  const [busy, setBusy] = useState(false)
  const [page, setPage] = useState(1)
  const [size, setSize] = useState(20)
  const [failed, setFailed] = useState(false)
  const agentId = projects.find(p => p.id === projectId)?.ownerAgentId || ''
  useEffect(() => {
    let current = true
    setFailed(false)
    rpc('get-memory-governance', { projectId, agentId }).then(result => {
      if (current) setData(result)
    }).catch(() => { if (current) setFailed(true) })
    return () => { current = false }
  }, [projectId, agentId, revision])
  useEffect(() => { setPage(1) }, [query, category, status, size])
  const refresh = () => reload(v => v + 1)
  const tidy = useMemoryTidy({
    state, activeProject, tidyScope, onOpenMemories, notify, onStateUpdated, onApplied: refresh,
    testId: 'settings-tidy-memories', disabled: busy || !!editing,
  })
  async function write(payload) {
    setBusy(true)
    try {
      const res = await rpc('save-memory', payload)
      notify?.(memoryWarning(res.warnings) || t('knowledge.memorySaved'), res.warnings?.length ? 'warn' : 'success')
      setEditing(null)
      refresh()
    } catch (err) {
      notify?.(err?.message || t('memory.failed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  if (failed) return <button type="button" className="ic-btn" onClick={refresh}>{t('memory.retry')}</button>
  if (!data) return <div className="ic-hint">{t('common.loading')}</div>
  const { stats, history, staleIds, warning, draft } = data
  const memories = tidy.isolated ? data.memories.filter(m => memoryOwnerKey(m) === tidy.scopeKey) : data.memories
  const pending = memories.filter(m => m.status === 'pending').length
  const conflicts = memoryConflictMap(data.conflicts)
  const term = query.trim().toLowerCase()
  const filtered = memories.filter(m =>
    (!status || (m.archivedAt ? 'archived' : m.status) === status)
    && (!category || m.category === category)
    && (!term || [m.id, m.title, m.content, m.authorAgentId].some(v => v?.toLowerCase().includes(term))))
    .sort((a, b) => memoryOwnerKey(a).localeCompare(memoryOwnerKey(b)))
  const slice = paginate(filtered, page, size)
  const groups = new Map()
  for (const memory of slice.items) {
    const key = memoryOwnerKey(memory)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(memory)
  }
  const max = stats.budget.maxChars
  const edit = m => {
    const { id, scope, scopeId, category, title, content } = m
    setEditing({ id, scope, scopeId, category, title, content })
  }
  return (
    <div className="ic-memory-settings">
      <section className="ic-set-list ic-memory-budget">
        <div className="ic-memory-tools">
          <BookOpen size={16} /><strong>{t('memory.budget')}</strong>
          <Choice aria-label={t('memory.budget')} value={projectId} disabled={!!editing}
            onChange={id => {
              // Categories depend on the selected project. A hidden filter from
              // a different project can otherwise make the new list look empty.
              setCategory('')
              setPage(1)
              setData(null)
              setProject(id)
            }}
            options={[{ value: '', label: t('memory.globalOnly') }, ...projects.map(projectOption)]} />
          <span>{t('memory.used', { used: stats.totalChars, max })}</span>
        </div>
        <progress aria-label={t('memory.budget')} value={Math.min(stats.totalChars, max)} max={max} className={warning ? 'warn' : ''} />
        <div className="ic-hint">{t('memory.coverage', { injected: stats.injected, total: stats.total, chars: stats.injectedChars })}</div>
        {state.settings?.memoryEnabled === false && <div className="ic-memory-alert">{t('memory.disabled')}</div>}
        {warning && <div className="ic-memory-alert">{t('memory.warning')} {staleIds.join(', ')}</div>}
        {draft && <button className="ic-btn sm" disabled={!!editing} onClick={() => edit(draft)}>{t('memory.draft')}</button>}
      </section>

      <div className="ic-memory-tools">
        <h2 className="ic-set-section-title">{t(tidy.isolated ? 'memory.scopedRecords' : 'memory.records')}</h2>
        <button className="ic-btn sm" disabled={!!editing} onClick={() => { setQuery(''); setCategory(''); setStatus('pending') }}>
          {t('knowledge.pending')} · {pending}
        </button>
        <button className="ic-btn sm" onClick={refresh} aria-label={t('agents.refresh')}><RefreshCw size={14} /></button>
        <button className="ic-btn sm primary" disabled={!!editing} onClick={() => edit({
          scope: projectId ? 'project' : 'global', scopeId: projectId, title: '', content: '', category: 'convention',
        })}><Plus size={14} />{projectId ? t('memory.newProject') : t('memory.newGlobal')}</button>
      </div>
      <div className="ic-hint">{tidy.hint}</div>
      {tidy.bar}
      {tidy.panel}
      <MemoryProposals key={tidy.scopeKey} domain={tidy.domain} state={state} disabled={busy || !!editing}
        Switch={Switch} onOpen={() => onOpenMemories('proposals')} />
      {!tidy.isolated && history.length > 0 && <details className="ic-memory-history">
        <summary>{t('memory.history')} · {history.length}</summary>
        {history.map(item => <Digest key={item.id} item={item} />)}
      </details>}
      {editing && !editing.id && <Editor initial={editing} busy={busy} cancel={() => setEditing(null)} onSave={write} />}
      <div className="ic-memory-tools ic-memory-filters">
        <input className="ic-input" type="search" disabled={!!editing} aria-label={t('memory.search')} placeholder={t('memory.search')} value={query} onChange={e => setQuery(e.target.value)} />
        <Choice disabled={!!editing} aria-label={t('knowledge.category')} value={category}
          onChange={setCategory} options={memoryCategoryOptions(memories)} />
        <Choice disabled={!!editing} aria-label={t('memory.status')} value={status} onChange={setStatus}
          options={[{ value: '', label: t('memory.status') }, ...Object.entries(statuses).map(([value, key]) => ({ value, label: t(key) }))]} />
      </div>
      {!filtered.length && <div className="ic-inline-empty">{t('memory.empty')}</div>}
      {[...groups].map(([key, rows]) => (
        <section className="ic-set-section" key={key}>
          <h3 className="ic-set-section-title">{resolveMemoryOwner(rows[0], projects, agents).label}</h3>
          <div className="ic-set-list">
            {rows.map(m => (
              <article className="ic-memory-record" key={m.id} data-id={m.id}>
                <div className="ic-memory-tools">
                  <strong>{m.title}</strong>
                  <span className="ic-badge">{MEMORY_CATEGORY_LABEL[m.category] || m.category}</span>
                  <span className="ic-hint">{statusLabel(m)}</span>
                </div>
                <div className="ic-hint">{m.id} · {t(roles[m.authorRole] || roles.legacy)} {m.authorAgentId} · {formatShanghaiTime(m.updatedAt)}</div>
                {conflicts.has(m.id) && <div className="ic-memory-conflict">{t('memory.conflict', { id: [...conflicts.get(m.id)].join(', ') })}</div>}
                {m.mergedFrom?.length > 0 && <div className="ic-hint">{t('memory.sources', { ids: m.mergedFrom.join(', ') })}</div>}
                {editing?.id === m.id
                  ? <Editor initial={editing} busy={busy} cancel={() => setEditing(null)} onSave={write} />
                  : <div className="ic-memory-body">{m.content}</div>}
                <div className="ic-memory-tools">
                  {workerMemory(m) ? <small className="ic-hint">{t('memory.readOnly')}</small>
                    : <button className="ic-btn sm" disabled={!!editing} onClick={() => edit(m)}>{t('common.edit')}</button>}
                  {workerMemory(m) && !m.archivedAt && m.status !== 'pending' &&
                    <button className="ic-btn sm" disabled={busy || !!editing} onClick={() => write({ id: m.id, status: 'pending' })}>{t('memory.reviewAgain')}</button>}
                  {m.status === 'pending' ? <>
                    <button className="ic-btn sm" disabled={busy || !!editing} onClick={() => write({ id: m.id, status: 'rejected' })}>{t('knowledge.reject')}</button>
                    <button className="ic-btn sm primary" disabled={busy || !!editing} onClick={() => write({ id: m.id, status: 'approved' })}>{t('knowledge.approve')}</button>
                  </> : <button className="ic-btn sm" disabled={busy || !!editing} onClick={() => write({ id: m.id, archived: !m.archivedAt })}>
                    {m.archivedAt ? t('common.restore') : t('common.archive')}
                  </button>}
                </div>
              </article>
            ))}
          </div>
        </section>
      ))}
      {!editing && <KbPager paged={slice} onPage={setPage} onPageSize={setSize} testId="memory-settings-pager" />}
    </div>
  )
}
