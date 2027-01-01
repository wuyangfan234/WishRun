import { localeTag, t as translate } from '../lib/i18n/index.js'
import { memoryCountSummary, memoryTotalsTitle } from '../lib/ui-copy.js'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AppWindow, Archive, ArchiveRestore, BookOpen, Check, Combine, Copy, Download, Eye, FileText, FolderOpen, History, ImagePlus, Pencil, Plus, RefreshCw, RotateCcw, Save, Search, Trash2, X } from 'lucide-react'
import { OrbitSparkIcon } from './Icons.jsx'
import BusyButton from './BusyButton.jsx'
import { usePresence, useRetainedValue } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import { useConfirm } from './ConfirmDialog.jsx'
import useBackLayer from './useBackLayer.js'
import useHoldPage, { isChanged } from './useHoldPage.js'
import useLiveRefresh from './useLiveRefresh.js'
import useDialogFocus from './useDialogFocus.js'
import {
  MAX_ATTACHMENT_BYTES,
  artifactArchiveUrl,
  copyText,
  fetchArtifacts,
  formatFileSize,
  formatShanghaiTime,
  rpc,
  uploadAttachment,
} from '../lib/api.js'
import { ATTACHMENT_ACCEPT, attachmentKind, formatAttachmentLimit, isSupportedAttachmentFile } from '../lib/attachments.js'
import { imeGuardProps } from '../lib/ime.js'
import { LoadFailed, LoadingState, UNKNOWN_COUNT } from './LoadState.jsx'
import { useMemoryTidy } from './MemoryTidy.jsx'
import MemoryProposals from './MemoryProposals.jsx'
import {
  KB_SORTS,
  MEMORY_CATEGORY_LABEL,
  MEMORY_SCOPE_FILTERS,
  sortByUpdated,
  filterMemories,
  memoryCategoryOptions,
  memoryWarning,
  workerMemory,
  summarize,
} from '../lib/knowledge-view.js'
import {
  DEFAULT_PAGE_SIZE,
  memoryOwnerKey,
  memoryOwnerOptions,
  normalizePageSize,
  paginate,
  resolveMemoryOwner,
} from '../lib/kb-governance.js'
import {
  resolveMemoryHomeBudget,
  MAX_MEMORY_CONTENT_CHARS as MAX_MEMORY_CONTENT,
  draftMergedMemory,
  summarizeMemoryOverview,
} from '../../../src/shared/memory-budget.mjs'
import {
  NoArtifactsIllustration,
  NoDocumentsIllustration,
  NoMemoriesIllustration,
  NoSearchIllustration,
} from './BrandIllustrations.jsx'
import { topicDisplayTitle } from '../lib/topic-locator.js'
import KbPager, { pageRange } from './KbPager.jsx'
import SkillLedger from './SkillLedger.jsx'
import { checkDocumentVersions, resetDocumentCache } from '../lib/doc-ref.js'
import RichContent from './RichContent.jsx'
import ArtifactPreviewDrawer from './ArtifactPreviewDrawer.jsx'
import FilePreviewDrawer from './FilePreviewDrawer.jsx'
import { buildLocalFileUrl, classifyLocalFile } from '../../../src/shared/local-file-kinds.mjs'

const MEMORY_CATEGORIES = [
  { value: 'general', get label() { return translate('knowledge.guidelines') } },
  { value: 'architecture', get label() { return translate('knowledge.architecture') } },
  { value: 'pitfall', get label() { return translate('knowledge.lessonsLearned') } },
  { value: 'decision', get label() { return MEMORY_CATEGORY_LABEL.decision } },
  { value: 'preference', get label() { return MEMORY_CATEGORY_LABEL.preference } },
  { value: 'convention', get label() { return translate('knowledge.codingConventions') } },
]

const CATEGORY_LABEL = MEMORY_CATEGORY_LABEL

const STATUS_META = {
  approved: { get label() { return translate('knowledge.active') }, tone: 'success' },
  pending: { get label() { return translate('knowledge.pending') }, tone: 'warn' },
  rejected: { get label() { return translate('knowledge.rejected') }, tone: 'danger' },
}

const STATUS_FILTERS = [
  { value: '', get label() { return translate('common.all') } },
  { value: 'approved', get label() { return translate('knowledge.active') } },
  { value: 'pending', get label() { return translate('knowledge.pending') } },
  { value: 'rejected', get label() { return translate('knowledge.rejected') } },
  { value: 'archived', get label() { return translate('common.archived') } },
]

const DOC_KIND_LABEL = { get artifact() { return translate('knowledge.artifact') }, get note() { return translate('knowledge.note') }, get spec() { return translate('knowledge.spec') }, get report() { return translate('knowledge.report') }, get plan() { return translate('knowledge.plan') }, get design() { return translate('knowledge.design') } }

const isArchived = m => Number(m?.archivedAt) > 0

function OwnerBadge({ owner, testId = 'kb-owner-badge' }) {
  return (
    <span className={`ic-badge ic-kb-owner ${owner.warn ? 'warn' : ''}`} title={owner.title} data-testid={testId} data-owner-kind={owner.kind}>
      {owner.label}
    </span>
  )
}

function artifactFile(file, baseDir) {
  const { kind, label } = classifyLocalFile(file.path)
  const url = options => buildLocalFileUrl(`./${file.path}`, { base: baseDir, literal: true, ...options })
  return {
    name: file.path, fileKind: kind, fileLabel: label, updatedAt: file.mtimeMs, size: file.size,
    url: url(), metaUrl: url({ meta: true }), downloadUrl: url({ download: true }),
  }
}

// #359 Web pages published by agents, in the same list as the files and documents of their topic.
function publishedPage(artifact) {
  const [{ version, totalBytes }] = artifact.versions
  return {
    page: { id: artifact.id, version }, name: artifact.title, updatedAt: artifact.updatedAt, size: totalBytes,
    fileLabel: `${translate('artifacts.webPage')} v${version}`, downloadUrl: artifactArchiveUrl(artifact.id, version),
  }
}

const NO_ARTIFACT_FILTER = Object.freeze({ projectId: '', topicId: '' })
const NO_PUBLISHED = Object.freeze({ artifacts: [], topics: [], total: 0 })

function ArtifactCenter({ groups, published, filter, projectName, query, sortOrder, openDetail, notify }) {
  const [target, setTarget] = useState(null)
  const [openPage, setOpenPage] = useState(null) // { id, version }
  const opened = openPage && published.artifacts.find(a => a.id === openPage.id)
  const q = query.trim().toLowerCase()
  const byTopic = new Map(groups.filter(g => !filter.topicId || g.topicId === filter.topicId).map(g => [g.topicId, { ...g, pages: [] }]))
  for (const artifact of published.artifacts) {
    const { topicId } = artifact
    if (!byTopic.has(topicId)) {
      byTopic.set(topicId, { topicId, title: published.topics.find(t => t.id === topicId)?.title, files: [], documents: [], pages: [] })
    }
    byTopic.get(topicId).pages.push(publishedPage(artifact))
  }
  const sections = [...byTopic.values()].map(group => {
    const rows = [
      ...group.pages,
      ...group.files.map(file => artifactFile(file, group.baseDir)),
      ...group.documents.map(doc => ({
        id: doc.id, name: doc.title, updatedAt: doc.updatedAt, fileLabel: translate('knowledge.artifact'),
        downloadUrl: `/api/documents/${encodeURIComponent(doc.id)}?download=1`,
      })),
    ].filter(row => !q || [group.title, group.topicId, row.name].some(s => s?.toLowerCase().includes(q)))
    const sorted = sortByUpdated(rows, sortOrder)
    // Pages come first: a topic can hold hundreds of files.
    return { ...group, items: [...sorted.filter(row => row.page), ...sorted.filter(row => !row.page)], updatedAt: sorted[0]?.updatedAt }
  }).filter(group => group.items.length)
  return (
    <div data-testid="artifact-center">
      {published.total > published.artifacts.length && (
        <p className="ic-hint">{translate('artifacts.showingLatest', { count: published.artifacts.length, total: published.total })}</p>
      )}
      {!sections.length && (
        <div className="ic-dashed-card ic-empty-state" data-testid="artifacts-empty">
          {q ? <NoSearchIllustration size={68} /> : <NoArtifactsIllustration size={76} />}
          <p className="ic-dashed-desc">{translate('knowledge.noArtifacts')}</p>
        </div>
      )}
      {sortByUpdated(sections, sortOrder).map(group => (
        <section key={group.topicId} className="ic-artifact-section">
          <h2 className="ic-kb-row-head">
            <FolderOpen size={17} />
            <span>{group.title || translate('knowledge.unassignedArtifacts')}</span>
            <span className="ic-badge">{group.items.length}</span>
          </h2>
          {group.truncated && <p className="ic-hint">{translate('knowledge.partialArtifacts')}</p>}
          {group.items.map(item => (
            <div key={item.downloadUrl} className="ic-artifact-row">
              <button type="button" className="ic-artifact-open"
                onClick={() => item.page ? setOpenPage(item.page) : item.id ? openDetail('document', item.id) : setTarget(item)}
                data-testid={item.page && `artifact-${item.page.id}`}>
                {item.page ? <AppWindow size={16} /> : item.id ? <BookOpen size={16} /> : <FileText size={16} />}
                <span>
                  <span className="ic-kb-row-title">{item.name}</span>
                  <span className="ic-kb-row-meta">
                    <span>{item.fileLabel}</span>
                    {item.size != null && <span>{formatFileSize(item.size)}</span>}
                    {item.fileKind === 'binary' && <span>{translate('knowledge.noPreview')}</span>}
                    <span>{formatShanghaiTime(item.updatedAt)}</span>
                  </span>
                </span>
              </button>
              <a className="ic-btn sm ghost" href={item.downloadUrl} download
                aria-label={translate('knowledge.downloadArtifact', { name: item.name })}>
                <Download size={14} />{translate('knowledge.download')}
              </a>
            </div>
          ))}
        </section>
      ))}
      <ArtifactPreviewDrawer
        artifact={opened || null}
        version={openPage?.version || 0}
        owner={opened ? [projectName(opened.projectId), topicDisplayTitle(published.topics.find(t => t.id === opened.topicId))].filter(Boolean).join(' · ') : ''}
        onVersion={version => setOpenPage({ ...openPage, version })}
        onClose={() => setOpenPage(null)}
        notify={notify}
      />
      <FilePreviewDrawer target={target} onClose={() => setTarget(null)} notify={notify}
        renderMarkdown={props => <RichContent {...props} notify={notify} />} />
    </div>
  )
}

// Row summaries live in lib/knowledge-view.js (unit-tested); re-exported for existing importers.
export { summarize }

export default function DocsMemoriesView({ state, phone = false, activeProject, tidyScope, initialTab = 'memories', onChangeTab, initialFocus = null, artifactRevision = 0, notify, onStateUpdated }) {
  const [tab, setTab] = useState(initialTab)
  const [library, setMemories] = useState([])
  const [memLoaded, setMemLoaded] = useState(false) // the memories have been read at least once
  const [memError, setMemError] = useState('')
  const [homeBudget, setHomeBudget] = useState(resolveMemoryHomeBudget)
  const [docPaged, setDocPaged] = useState({ items: [], total: 0, documentCount: null }) // documentCount null: never read
  const [docLoading, setDocLoading] = useState(true)
  const [docError, setDocError] = useState('')
  const [docRevision, setDocRevision] = useState(0)
  const [detailDoc, setDetailDoc] = useState(null)
  const [artifacts, setArtifacts] = useState([])
  const [published, setPublished] = useState(null)
  const [artifactFilter, setArtifactFilter] = useState(NO_ARTIFACT_FILTER)
  const showArtifacts = tab === 'artifacts'
  const showSkills = tab === 'skills'
  const [skillRevision, setSkillRevision] = useState(0)
  const [memFilterStatus, setMemFilterStatus] = useState('')
  const [memFilterCategory, setMemFilterCategory] = useState('')
  const [memFilterScope, setMemFilterScope] = useState('')
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [sortOrder, setSortOrder] = useState('updated-desc')
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(false)
  // Detail drawer: { type: 'memory' | 'document', id }
  const [selected, setSelected] = useState(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  // #62 governance: owner filter, pagination, multi-select (batch archive / merge), merge draft
  const [memFilterOwner, setMemFilterOwner] = useState('')
  const [memPage, setMemPage] = useState(1)
  const [docPage, setDocPage] = useState(1)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [inboxOpen, setInboxOpen] = useState(!!initialFocus?.proposals)
  const [inboxRevision, setInboxRevision] = useState(0)
  const showInbox = tab === 'memories' && inboxOpen
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyRows, setHistoryRows] = useState([])
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE)
  const [picked, setPicked] = useState(() => new Set())
  const [mergeDraft, setMergeDraft] = useState(null)
  const lastMergeDraftRef = useRef(null)
  if (mergeDraft) lastMergeDraftRef.current = mergeDraft
  const mergePresence = usePresence(Boolean(mergeDraft), 150, 'ic-modal-exit')
  const shownMergeDraft = mergeDraft || lastMergeDraftRef.current
  const [mergeSourceAction, setMergeSourceAction] = useState('keep')
  const [busy, setBusy] = useState(false)

  // New/Edit Memory modal
  const [memForm, setMemForm] = useState({ id: '', scope: '', scopeId: '', category: 'general', title: '', content: '' })
  const [memOpened, setMemOpened] = useState(null)
  const [memSaving, setMemSaving] = useState(false)
  const memSavingRef = useRef(false)
  const memModal = Boolean(memOpened)
  const memDirty = memModal && isChanged(memForm, memOpened)
  useHoldPage('memory-editor', memDirty, '[data-testid="kb-memory-modal"]')
  const { confirmDiscard, dialog: discardDialog } = useConfirm()
  const closeMemory = async () => {
    if (!memDirty || await confirmDiscard()) setMemOpened(null)
  }
  const memPresence = usePresence(memModal, 150, 'ic-modal-exit')

  // New/Edit Document modal
  // Keep the draft and its baseline together so a delayed save can settle just the editor that sent it.
  const [{ form: docForm, opened: docOpened }, setDocEditor] = useState({
    form: { id: '', projectId: '', title: '', kind: 'note', content: '' }, opened: null,
  })
  const setDocForm = update => setDocEditor(editor => ({ ...editor, form: update(editor.form) }))
  const closeDoc = () => setDocEditor(editor => ({ ...editor, opened: null }))
  const docModal = Boolean(docOpened)
  const docPresence = usePresence(docModal, 150, 'ic-modal-exit')
  const [docSaving, setDocSaving] = useState(false)
  const docSavingRef = useRef(false)
  const [docPreviewMode, setDocPreviewMode] = useState(false)
  const [docUploading, setDocUploading] = useState(false)
  useHoldPage(`doc-editor:${docForm.id || 'new'}`, docModal && (docUploading || isChanged(docForm, docOpened)), '[data-testid="kb-doc-modal"]')
  const docFileInputRef = useRef(null)

  const insertDocImages = async rawFiles => {
    const files = Array.from(rawFiles || []).filter(Boolean)
    if (!files.length) return
    setDocUploading(true)
    try {
      for (const file of files) {
        const name = file.name || `doc-image-${Date.now()}.png`
        if (file.size === 0) {
          notify?.(translate('knowledge.isEmpty', { name }), 'error')
          continue
        }
        if (!isSupportedAttachmentFile(file)) {
          notify?.(translate('common.attachmentBlocked', { name }), 'error')
          continue
        }
        if (file.size > MAX_ATTACHMENT_BYTES) {
          notify?.(translate('common.attachmentTooLarge', { name, second: formatFileSize(file.size), size: formatAttachmentLimit() }), 'error')
          continue
        }
        try {
          const res = await uploadAttachment(file, { scope: 'document', filename: name }).promise
          const alt = (res.attachment.originalName || name).replace(/[\[\]]/g, '')
          // #75: only images are embedded; documents / other files become a link that renders as a file card.
          const md = attachmentKind(res.attachment) === 'image'
            ? `\n![${alt}](attachment://${res.attachment.id})\n`
            : `\n[${alt}](attachment://${res.attachment.id})\n`
          setDocForm(f => ({ ...f, content: `${f.content || ''}${md}` }))
          notify?.(res.deduplicated ? translate('knowledge.reusedAndInserted', { alt }) : translate('knowledge.uploadedAndInserted', { alt }), 'success')
        } catch (err) {
          notify?.(String(err?.message || translate('knowledge.failedToUpload', { name })), 'error')
        }
      }
    } finally {
      setDocUploading(false)
    }
  }

  const projects = state?.projects || []
  const agents = state?.agents || []
  const projectName = id => {
    const p = projects.find(x => x.id === id)
    return p ? (p.displayName || p.name) : ''
  }

  const loadSeqRef = useRef(0)
  const loadData = useCallback(async ({ quiet = false } = {}) => {
    const seq = ++loadSeqRef.current
    if (!quiet) setLoading(true)
    const artifactsRead = showArtifacts && rpc('list-artifacts')
      .then(res => setArtifacts(res.groups), err => { if (!quiet) notify?.(String(err?.message || err), 'error') })
    try {
      const res = await rpc('list-memories', { archived: 'include' })
      if (seq !== loadSeqRef.current) return
      setMemories(res.memories || [])
      if (res.homeBudget) setHomeBudget(res.homeBudget)
      setMemLoaded(true)
      setMemError('')
    } catch (err) {
      if (seq === loadSeqRef.current) setMemError(String(err?.message || err))
    } finally {
      await artifactsRead
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }, [notify, showArtifacts])

  useEffect(() => {
    loadData()
  }, [loadData])

  // #359 `artifactRevision` grows whenever an agent publishes, so an open list follows along.
  useEffect(() => {
    if (!showArtifacts) return undefined
    const controller = new AbortController()
    fetchArtifacts(artifactFilter, controller.signal).then(setPublished, err => {
      if (controller.signal.aborted) return
      setPublished(prev => prev || NO_PUBLISHED)
      notify?.(String(err?.message || err), 'error')
    })
    return () => controller.abort()
  }, [showArtifacts, artifactFilter, artifactRevision, docRevision, notify])

  const artifactGroups = artifacts.filter(g => !artifactFilter.projectId || g.projectId === artifactFilter.projectId)
  const artifactTopics = new Map([...artifactGroups.map(g => [g.topicId, g.title]), ...(published?.topics || []).map(t => [t.id, t.title])])

  // Prefetch a single page for the tab count. Typing in memories or artifacts never scans documents.
  const docQuery = tab === 'documents' ? query.trim() : ''
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setDocLoading(true)
    rpc('list-documents', {
      page: docPage, limit: pageSize, query: docQuery, sort: sortOrder, ranking: 'literal', matchKind: true,
    }, { signal }).then(({ documents, total, documentCount, offset, limit }) => {
      if (signal.aborted) return
      checkDocumentVersions(documents)
      const page = 1 + offset / limit
      setDocPaged({
        items: documents, page, total, documentCount, pageSize: limit, pageCount: Math.max(1, Math.ceil(total / limit)),
        from: total ? offset + 1 : 0, to: offset + documents.length,
      })
      setDocError('')
      if (page !== docPage) setDocPage(page)
    }).catch(err => {
      if (!signal.aborted) setDocError(String(err?.message || err))
    }).finally(() => {
      if (!signal.aborted) setDocLoading(false)
    })
    return () => controller.abort()
  }, [docPage, pageSize, docQuery, sortOrder, docRevision])

  // Deep links and artifact documents may be absent from the current page. Re-open by ID every time.
  useEffect(() => {
    setDetailDoc(null)
    if (selected?.type !== 'document') return
    const controller = new AbortController()
    const { signal } = controller
    rpc('get-document', { id: selected.id }, { signal }).then(({ document }) => {
      if (signal.aborted) return
      if (!document) throw new Error(translate('knowledge.deleted', { id: selected.id }))
      setDetailDoc(document)
    }).catch(err => {
      if (!signal.aborted) {
        setSelected(null)
        notify?.(String(err?.message || err), 'error')
      }
    })
    return () => controller.abort()
  }, [selected, notify])

  // #481 The lists and the open document, in place: the page, the filters and the drawer stay as they are.
  useLiveRefresh(() => {
    loadData({ quiet: true })
    setDocRevision(v => v + 1)
    if (selected?.type !== 'document') return
    const { id } = selected
    rpc('get-document', { id }).then(({ document }) => {
      if (document) setDetailDoc(prev => (prev?.id === id ? document : prev))
    }, () => {})
  })

  useEffect(() => {
    if (initialTab) setTab(initialTab)
  }, [initialTab])

  // Deep-link from ⌘K search hits (`opts: { tab, id }`): switch tab and open the matching detail drawer.
  useEffect(() => {
    if (initialFocus?.proposals) { setHistoryOpen(false); setInboxOpen(true); return }
    if (!initialFocus?.id) return
    setInboxOpen(false)
    if (initialFocus.tab) setTab(initialFocus.tab)
    if (initialFocus.tab === 'skills') return
    const type = initialFocus.tab === 'documents' ? 'document' : 'memory'
    setConfirmDelete(false)
    setSelected({ type, id: initialFocus.id })
  }, [initialFocus])

  const closeDetail = () => {
    setSelected(null)
    setConfirmDelete(false)
  }

  const switchTab = next => {
    closeDetail()
    setInboxOpen(false)
    setTab(next)
    onChangeTab?.(next)
  }

  useBackLayer(showInbox, LAYER.detail, () => setInboxOpen(false))
  useBackLayer(selected, LAYER.card, closeDetail)
  useBackLayer(memModal, LAYER.dialog, closeMemory)
  useBackLayer(docModal, LAYER.dialog, closeDoc)
  useBackLayer(mergeDraft, LAYER.dialog, () => { if (!busy) setMergeDraft(null) })

  // Tab stays in the layer and focus goes back to the row that opened it; Esc keeps its handler below.
  const detailRef = useRef(null)
  const memModalRef = useRef(null)
  const docModalRef = useRef(null)
  const mergeModalRef = useRef(null)
  useDialogFocus(detailRef, { open: Boolean(selected) })
  useDialogFocus(memModalRef, { open: memModal, onEscape: closeMemory })
  useDialogFocus(docModalRef, { open: Boolean(docModal) })
  useDialogFocus(mergeModalRef, { open: Boolean(mergeDraft) })

  useEffect(() => {
    if (!selected || memModal || docModal || mergeDraft) return undefined
    const onKey = e => { if (e.key === 'Escape') closeDetail() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selected, memModal, docModal, mergeDraft])

  const openDetail = (type, id) => {
    setConfirmDelete(false)
    setSelected({ type, id })
  }

  const openMemory = form => {
    setMemForm(form)
    setMemOpened(form)
  }

  const openNewMemory = () => {
    openMemory({
      id: '',
      scope: activeProject ? 'project' : '',
      scopeId: activeProject?.id || '',
      category: 'architecture',
      title: '',
      content: '',
    })
  }

  const openEditMemory = m => {
    openMemory({
      id: m.id,
      scope: m.scope === 'project' || m.scope === 'agent' ? m.scope : '',
      scopeId: m.scopeId || '',
      category: m.category || 'general',
      title: m.title || '',
      content: m.content || '',
    })
  }

  const saveMemory = async e => {
    e.preventDefault()
    if (memSavingRef.current || !memOpened) return
    memSavingRef.current = true
    setMemSaving(true)
    const editing = Boolean(memForm.id)
    try {
      const res = await rpc('save-memory', {
        ...(editing ? { id: memForm.id, scope: memForm.scope || 'global' } : {}),
        ...(!editing && memForm.scope ? { scope: memForm.scope } : {}),
        scopeId: memForm.scope ? memForm.scopeId : '',
        category: memForm.category,
        title: memForm.title.trim(),
        content: memForm.content.trim(),
        // Editing keeps the current review status; only new entries are created approved.
        ...(editing ? {} : { status: 'approved' }),
      })
      notify?.(memoryWarning(res.warnings) || translate('knowledge.memorySaved'), res.warnings?.length ? 'warn' : 'success')
      setMemOpened(current => current === memOpened ? null : current)
      if (res?.memory?.id) {
        setMemories(list => [res.memory, ...list.filter(x => x.id !== res.memory.id)])
        if (editing) setSelected({ type: 'memory', id: res.memory.id })
      }
      await loadData()
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      memSavingRef.current = false
      setMemSaving(false)
    }
  }

  const reviewMemory = async (mem, nextStatus) => {
    try {
      await rpc('save-memory', { id: mem.id, status: nextStatus })
      notify?.(nextStatus === 'approved' ? translate('knowledge.memoryApproved') : translate('knowledge.memoryRejected'), 'success')
      await loadData()
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    }
  }

  // #62 archive / restore through the existing save-memory RPC ({ id, archived } only: updated_at is kept).
  const setArchived = async (ids, archived) => {
    const list = memories.filter(m => ids.includes(m.id))
    const eligible = archived ? list.filter(m => m.status !== 'pending' && !isArchived(m)) : list.filter(isArchived)
    const skipped = list.length - eligible.length
    if (!eligible.length) {
      notify?.(archived ? translate('knowledge.noneToArchiveApproveOrReject') : translate('knowledge.noArchivedMemoriesSelected'), 'error')
      return
    }
    setBusy(true)
    try {
      for (const m of eligible) await rpc('save-memory', { id: m.id, archived })
      notify?.(translate('knowledge.memories', { first: archived ? translate('common.archived') : translate('knowledge.restored'), count: eligible.length, third: skipped ? translate('knowledge.skipped', { skipped }) : '', fourth: archived ? translate('knowledge.excludedFromContextRecoverableUnderArchived') : '' }), 'success')
      setPicked(new Set())
      await loadData()
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
      await loadData()
    } finally {
      setBusy(false)
    }
  }

  const togglePick = id => setPicked(prev => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })

  const openMerge = () => {
    const draft = draftMergedMemory(memories.filter(m => picked.has(m.id)))
    if (!draft) {
      notify?.(translate('knowledge.selectAtLeastTwoMemoriesTo'), 'error')
      return
    }
    setMergeSourceAction('keep')
    setMergeDraft(draft)
  }

  const confirmMerge = async e => {
    e.preventDefault()
    if (!mergeDraft) return
    setBusy(true)
    try {
      const res = await rpc('save-memory', {
        scope: mergeDraft.scope || 'global',
        scopeId: mergeDraft.scope === 'project' || mergeDraft.scope === 'agent' ? mergeDraft.scopeId : '',
        category: mergeDraft.category,
        title: mergeDraft.title.trim(),
        content: mergeDraft.content.trim(),
        status: 'approved',
        mergedFrom: mergeDraft.mergedFrom,
      })
      const sources = memories.filter(m => mergeDraft.mergedFrom.includes(m.id))
      let handled = 0
      if (mergeSourceAction === 'archive') {
        for (const m of sources) {
          if (m.status === 'pending' || isArchived(m)) continue
          await rpc('save-memory', { id: m.id, archived: true })
          handled += 1
        }
      }
      const tail = mergeSourceAction === 'archive' ? translate('knowledge.archivedOriginals', { handled }) : translate('knowledge.keptOriginals')
      notify?.(translate('knowledge.savedMergedMemory', { tail }), 'success')
      setMergeDraft(null)
      setPicked(new Set())
      await loadData()
      if (res?.memory?.id) setSelected({ type: 'memory', id: res.memory.id })
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const tidy = useMemoryTidy({
    state, activeProject, tidyScope, enabled: tab === 'memories', onStateUpdated, notify,
    testId: 'btn-tidy-memories', disabled: busy,
    inbox: { open: showInbox, onClick: () => { setHistoryOpen(false); setInboxOpen(open => !open) } },
    onApplied() {
      void loadData()
      if (historyOpen) void loadHistory()
    },
  })
  const isolated = tab === 'memories' && (tidy.isolated || historyOpen || showInbox)
  const memories = useMemo(() => isolated ? library.filter(m => memoryOwnerKey(m) === tidy.scopeKey) : library,
    [isolated, library, tidy.scopeKey])
  const govMountedRef = useRef(true)
  const historyReqRef = useRef(0)
  useEffect(() => {
    govMountedRef.current = true
    return () => { govMountedRef.current = false }
  }, [])
  const loadHistory = useCallback(async () => {
    const reqId = ++historyReqRef.current
    if (!tidy.domain) { setHistoryLoading(false); return }
    setHistoryLoading(true)
    try {
      const res = await rpc('list-memory-history', { ...tidy.domain, limit: 25 })
      if (!govMountedRef.current || reqId !== historyReqRef.current) return
      setHistoryRows(Array.isArray(res?.history) ? res.history : [])
    } catch (err) {
      if (!govMountedRef.current || reqId !== historyReqRef.current) return
      notify?.(String(err?.message || err), 'error')
    } finally {
      if (govMountedRef.current && reqId === historyReqRef.current) setHistoryLoading(false)
    }
  }, [notify, tidy.domain])
  useEffect(() => {
    setHistoryRows([])
    if (historyOpen && tab === 'memories') void loadHistory()
    return () => { historyReqRef.current++ }
  }, [historyOpen, tab, loadHistory])

  const runUndoHistory = async historyId => {
    setBusy(true)
    try {
      await rpc('undo-memory-history', { historyId })
      if (!govMountedRef.current) return
      notify?.(translate('knowledge.memoryChangeUndone'), 'success')
      await Promise.all([loadData(), loadHistory()])
    } catch (err) {
      if (govMountedRef.current) notify?.(String(err?.message || err), 'error')
    } finally {
      if (govMountedRef.current) setBusy(false)
    }
  }

  const openDocEditor = form => {
    setDocEditor({ form, opened: form })
    setDocPreviewMode(false)
  }

  const openNewDoc = () => openDocEditor({ id: '', projectId: activeProject?.id || '', title: '', kind: 'note', content: '' })

  const openEditDoc = doc => {
    openDocEditor({
      id: doc.id,
      baseDir: doc.baseDir || '',
      projectId: doc.projectId || '',
      title: doc.title || '',
      kind: doc.kind || 'note',
      content: doc.content || '',
    })
  }

  const saveDoc = async e => {
    e.preventDefault()
    if (docSavingRef.current || !docOpened) return
    docSavingRef.current = true
    setDocSaving(true)
    const editing = Boolean(docForm.id)
    try {
      const res = await rpc('save-document', {
        ...(editing ? { id: docForm.id } : {}),
        projectId: docForm.projectId,
        title: docForm.title.trim(),
        kind: docForm.kind,
        content: docForm.content,
      })
      notify?.(translate('knowledge.documentSaved'), 'success')
      const { id } = res.document
      setDocEditor(current => {
        if (current.opened !== docOpened) return current
        if (!isChanged(current.form, docForm)) return { ...current, opened: null }
        // The next save updates this row. Only the submitted snapshot is clean.
        return { form: { ...current.form, id }, opened: { ...docForm, id } }
      })
      resetDocumentCache(id)
      if (editing) setDetailDoc(res.document)
      else setDocPage(1)
      setDocRevision(v => v + 1)
      if (showArtifacts) await loadData()
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      docSavingRef.current = false
      setDocSaving(false)
    }
  }

  const removeDoc = async id => {
    try {
      await rpc('delete-document', { id })
      notify?.(translate('knowledge.documentDeleted'), 'success')
      resetDocumentCache(id)
      closeDetail()
      setDocRevision(v => v + 1)
      if (showArtifacts) await loadData()
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    }
  }

  // #62: archived rows only appear under「已归档」; every other tab counts and lists live rows.
  const liveMemories = useMemo(() => memories.filter(m => !isArchived(m)), [memories])
  const archivedMemories = useMemo(() => memories.filter(isArchived), [memories])
  const statusCounts = useMemo(() => {
    const c = { '': liveMemories.length, approved: 0, pending: 0, rejected: 0, archived: archivedMemories.length }
    for (const m of liveMemories) if (c[m.status] !== undefined) c[m.status] += 1
    return c
  }, [liveMemories, archivedMemories])
  const overview = useMemo(() => summarizeMemoryOverview(memories), [memories])
  const viewingArchived = memFilterStatus === 'archived'
  const visibleMemories = filterMemories(viewingArchived ? archivedMemories : liveMemories, {
    status: viewingArchived ? '' : memFilterStatus,
    category: memFilterCategory,
    scope: memFilterScope,
    query,
    sort: sortOrder,
  }).filter(m => !memFilterOwner || memoryOwnerKey(m) === memFilterOwner)
  const categoryOptions = useMemo(() => memoryCategoryOptions(memories), [localeTag(), memories])
  const ownerOptions = useMemo(() => memoryOwnerOptions(memories, projects, agents), [localeTag(), memories, projects, agents])
  const extraFilters = Boolean(memFilterCategory || memFilterScope || memFilterOwner)
  const memPaged = paginate(visibleMemories, memPage, pageSize)
  const ownerOf = m => resolveMemoryOwner(m, projects, agents)
  const pickedList = memories.filter(m => picked.has(m.id))
  const pickedArchivable = pickedList.filter(m => m.status !== 'pending' && !isArchived(m)).length
  const pickedRestorable = pickedList.filter(isArchived).length

  // Any filter / search / sort change starts from page 1; paginate() also clamps when the list shrinks.
  useEffect(() => { setMemPage(1) }, [query, memFilterStatus, memFilterCategory, memFilterScope, memFilterOwner, sortOrder])
  // Selection never survives a tab switch (a hidden pick would be acted on by the batch bar).
  useEffect(() => { setPicked(new Set()) }, [tab, memFilterStatus])

  const selectedItem = selected?.type === 'document'
    ? (detailDoc?.id === selected.id ? detailDoc : null)
    : selected && memories.find(m => m.id === selected.id)
  const detailPresence = usePresence(Boolean(selectedItem), 170, 'ic-drawer-exit')
  const retainedDetail = useRetainedValue({ selected, item: selectedItem }, Boolean(selectedItem))
  const detailItem = retainedDetail?.item || null
  const detailSel = retainedDetail?.selected || null

  const copyBody = async (content, label) => {
    const ok = await copyText(content || '')
    if (ok) notify?.(translate('knowledge.copied', { label }), 'success')
    else notify?.(translate('docRefCard.copyFailedSelectTheTextAnd'), 'error')
  }

  // #456 A number that was never read is unknown, and after a failed read a 0 is not believed either.
  const countOf = (n, known, error) => (known && (n > 0 || !error) ? n : UNKNOWN_COUNT)

  const renderEmpty = (title, desc, onCreate, createLabel, primary = true, scene = 'memories') => (
    <div className="ic-dashed-card ic-empty-state">
      {scene === 'documents'
        ? <NoDocumentsIllustration size={76} />
        : scene === 'search'
          ? <NoSearchIllustration size={68} />
          : <NoMemoriesIllustration size={76} />}
      <div className="ic-dashed-title">{title}</div>
      {desc && <p className="ic-dashed-desc">{desc}</p>}
      {onCreate && (
        <div className="ic-empty-actions">
          <button type="button" className={`ic-btn sm ${primary ? 'primary' : ''}`} onClick={onCreate}>
            {primary && <Plus size={14} />}
            {createLabel}
          </button>
        </div>
      )}
    </div>
  )

  const conditions = tab === 'memories' ? [memFilterCategory, memFilterScope, memFilterOwner]
    : showArtifacts ? [artifactFilter.projectId, artifactFilter.topicId] : []
  const filterCount = conditions.filter(Boolean).length + Number(sortOrder !== 'updated-desc')
  const subtitle = (
    <div className="ic-hint ic-kb-hints">
      <div className="ic-kb-subtitle">
        {showArtifacts ? translate('knowledge.artifactsInfo') : translate('knowledge.activeMemoriesAndDocumentsAreAdded')}
      </div>
      {tab === 'memories' && <div>{tidy.hint}</div>}
    </div>
  )
  const filters = (
    <div className="ic-kb-filters" data-testid="kb-filters">
      {tab === 'documents' && docPaged.total > 0 && (
        <span className="ic-hint" role="status" aria-busy={docLoading}>
          {pageRange(docPaged, translate('knowledge.docs'))}
        </span>
      )}
      {tab === 'memories' && (
        <>
          <select
            className={`ic-select sm ic-kb-filter ${memFilterCategory ? 'is-set' : ''}`}
            value={memFilterCategory}
            onChange={e => setMemFilterCategory(e.target.value)}
            aria-label={translate('knowledge.filterByCategory')}
            data-testid="kb-filter-category"
          >
            {categoryOptions.map(o => <option key={o.value || 'all'} value={o.value}>{o.label}</option>)}
          </select>
          <select
            className={`ic-select sm ic-kb-filter ${memFilterScope ? 'is-set' : ''}`}
            value={memFilterScope}
            onChange={e => setMemFilterScope(e.target.value)}
            aria-label={translate('knowledge.filterByScope')}
            data-testid="kb-filter-scope"
          >
            {MEMORY_SCOPE_FILTERS.map(o => <option key={o.value || 'all'} value={o.value}>{o.label}</option>)}
          </select>
          <select
            className={`ic-select sm ic-kb-filter ${memFilterOwner ? 'is-set' : ''}`}
            value={memFilterOwner}
            onChange={e => setMemFilterOwner(e.target.value)}
            aria-label={translate('knowledge.filterByOwner')}
            data-testid="kb-filter-owner"
          >
            {ownerOptions.map(o => <option key={o.value || 'all'} value={o.value}>{o.warn ? `⚠ ${o.label}` : o.label}</option>)}
          </select>
        </>
      )}
      {showArtifacts && (
        <>
          <select
            className={`ic-select sm ic-kb-filter ${artifactFilter.projectId ? 'is-set' : ''}`}
            value={artifactFilter.projectId}
            onChange={e => setArtifactFilter({ projectId: e.target.value, topicId: '' })}
            aria-label={translate('artifacts.filterByProject')}
            data-testid="kb-artifact-project"
          >
            <option value="">{translate('artifacts.allProjects')}</option>
            {projects.map(p => <option key={p.id} value={p.id}>{projectName(p.id)}</option>)}
          </select>
          <select
            className={`ic-select sm ic-kb-filter ${artifactFilter.topicId ? 'is-set' : ''}`}
            value={artifactFilter.topicId}
            onChange={e => setArtifactFilter({ ...artifactFilter, topicId: e.target.value })}
            aria-label={translate('artifacts.filterByTopic')}
            data-testid="kb-artifact-topic"
          >
            <option value="">{translate('artifacts.allTopics')}</option>
            {[...artifactTopics].map(([id, title]) => id && <option key={id} value={id}>{title}</option>)}
          </select>
        </>
      )}
      <select
        className="ic-select sm ic-kb-filter"
        value={sortOrder}
        onChange={e => { setSortOrder(e.target.value); setDocPage(1) }}
        aria-label={translate('knowledge.sort')}
        data-testid="kb-sort"
      >
        {KB_SORTS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </div>
  )

  return (
    <div className="ic-page-scroll ic-kb-page">
      <div className="ic-page-inner">
        <header className="ic-kb-header" data-testid="kb-header">
          <div className="ic-kb-title-block ic-page-head-text">
            <h1 className="ic-page-title">{translate('nav.knowledge')}</h1>
          </div>

          <div className="ic-kb-head-actions" data-testid="kb-actions">
            {tab === 'memories' && (
              <div className="ic-kb-secondary-actions" data-testid="kb-secondary-actions">
                <button
                  type="button"
                  className="ic-btn ghost"
                  onClick={() => { setInboxOpen(false); setHistoryOpen(open => !open) }}
                  aria-expanded={historyOpen}
                  title={translate('knowledge.viewAndUndoMemoryRevisions')}
                  data-testid="btn-memory-history"
                >
                  <History size={14} />
                  {translate('knowledge.history')}
                </button>
                {tidy.button}
              </div>
            )}
            <div className="ic-kb-core-actions" data-testid="kb-core-actions">
              {!showArtifacts && !showSkills && (
                <span className="ic-kb-primary-slot">
                  <button
                    type="button"
                    className="ic-btn primary ic-kb-primary-btn"
                    onClick={tab === 'memories' ? openNewMemory : openNewDoc}
                    data-testid={tab === 'memories' ? 'kb-btn-add-memory' : 'kb-btn-new-document'}
                  >
                    <Plus size={14} />
                    <span>{tab === 'memories' ? translate('knowledge.addMemory') : translate('knowledge.newDocument')}</span>
                  </button>
                  <span className="ic-kb-primary-sizer" aria-hidden="true">
                    <Plus size={14} />
                    <span>{translate('knowledge.addMemory')}</span>
                  </span>
                  <span className="ic-kb-primary-sizer" aria-hidden="true">
                    <Plus size={14} />
                    <span>{translate('knowledge.newDocument')}</span>
                  </span>
                </span>
              )}
              <button
                type="button"
                className="ic-btn icon ic-kb-refresh-btn"
                onClick={showSkills ? () => setSkillRevision(v => v + 1) : () => {
                  if (showInbox) setInboxRevision(v => v + 1)
                  setDocRevision(v => v + 1)
                  loadData()
                }}
                disabled={!showSkills && (loading || docLoading)}
                title={translate('agents.refresh')}
                aria-label={translate('agents.refresh')}
                data-testid="kb-btn-refresh"
              >
                <RefreshCw size={14} />
              </button>
            </div>
          </div>

          <div
            className="ic-tab-group ic-kb-primary-tabs"
            role="tablist"
            aria-label={translate('nav.knowledge')}
            data-testid="kb-primary-tabs"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'memories'}
              className={`ic-tab-btn ${tab === 'memories' ? 'active' : ''}`}
              onClick={() => switchTab('memories')}
              data-testid="kb-tab-memories"
            >
              <OrbitSparkIcon size={14} />
              <span className="ic-kb-tab-label">{translate('knowledge.memories2')}</span>
              <span className="ic-kb-count ic-kb-tab-count" data-testid="kb-count-memories">{countOf(liveMemories.length, memLoaded, memError)}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'documents'}
              className={`ic-tab-btn ${tab === 'documents' ? 'active' : ''}`}
              onClick={() => switchTab('documents')}
              data-testid="kb-tab-documents"
            >
              <BookOpen size={14} />
              <span className="ic-kb-tab-label">{translate('diagnostics.documents')}</span>
              <span className="ic-kb-count ic-kb-tab-count" data-testid="kb-count-documents">{countOf(docPaged.documentCount, docPaged.documentCount !== null, docError)}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={showArtifacts}
              className={`ic-tab-btn ${showArtifacts ? 'active' : ''}`}
              onClick={() => switchTab('artifacts')}
              data-testid="kb-artifacts"
            >
              <FolderOpen size={14} />
              <span className="ic-kb-tab-label">{translate('knowledge.artifacts')}</span>
            </button>
            <button type="button" role="tab" aria-selected={showSkills}
              className={`ic-tab-btn ${showSkills ? 'active' : ''}`}
              onClick={() => switchTab('skills')} data-testid="kb-tab-skills">
              <Combine size={14} />
              <span className="ic-kb-tab-label">{translate('knowledge.skills')}</span>
            </button>
          </div>
          {!phone && !showSkills && subtitle}
        </header>

        {tab === 'memories' && tidy.bar}

        {tab === 'memories' && historyOpen && (
          <div className="ic-kb-gov-panel" data-testid="memory-history-panel">
            <div className="ic-kb-gov-head">
              <div className="ic-tidy-line">
                <strong>{translate('knowledge.recentRevisionsWithConflictChecksOn')}</strong>
                {tidy.domain && <OwnerBadge owner={ownerOf(tidy.domain)} testId="kb-history-owner" />}
              </div>
              <button type="button" className="ic-btn icon sm" onClick={() => setHistoryOpen(false)} aria-label={translate('knowledge.closeHistory')}>
                <X size={13} />
              </button>
            </div>
            {tidy.history}
            {!tidy.domain ? null : historyLoading ? (
              <div className="ic-muted">{translate('common.loading')}</div>
            ) : historyRows.length === 0 ? (
              <div className="ic-muted">{translate('knowledge.noRevisionsYet')}</div>
            ) : (
              <div className="ic-kb-gov-list">
                {historyRows.filter(h => memoryOwnerKey(h) === tidy.scopeKey).map(h => (
                  <div key={h.id} className="ic-kb-gov-row">
                    <span className="ic-mono ic-muted">#{h.revision}</span>
                    <span className="ic-badge">{h.action}</span>
                    <span className="ic-kb-gov-title">{h.next?.title || h.prev?.title || h.memoryId}</span>
                    <span className="ic-muted ic-kb-gov-time">{formatShanghaiTime(h.createdAt)}</span>
                    {h.undoable && !h.undoneByRevision && (
                      <button type="button" className="ic-btn ghost sm" disabled={busy} onClick={() => runUndoHistory(h.id)}>
                        <RotateCcw size={12} />
                        {translate('knowledge.undo')}
                      </button>
                    )}
                    {h.undoneByRevision > 0 && <span className="ic-muted">{translate('knowledge.undone')}</span>}
                    {h.redacted && <span className="ic-muted">{translate('knowledge.redacted')}</span>}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === 'memories' && tidy.panel}
        {showInbox ? (
          <MemoryProposals key={tidy.scopeKey} domain={tidy.domain} state={state} revision={inboxRevision}
            disabled={busy} onApplied={() => { setPicked(new Set()); void loadData() }} />
        ) : showSkills ? (
          <SkillLedger projects={projects} revision={skillRevision}
            initialProjectId={initialFocus?.tab === 'skills' ? initialFocus.id : activeProject?.id} />
        ) : <>
        <div className="ic-kb-toolbar">
          <label className="ic-kb-search">
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={e => { setQuery(e.target.value); setDocPage(1) }}
              placeholder={showArtifacts ? translate('knowledge.searchArtifacts') : tab === 'memories' ? translate('knowledge.searchMemoryTitlesOrContent') : translate('knowledge.searchDocumentTitlesOrContent')}
              aria-label={translate('knowledge.searchKnowledge')}
              {...imeGuardProps()}
            />
          </label>
          {phone && (
            <button type="button" className="ic-btn ic-kb-filter-toggle" aria-expanded={filtersOpen}
              aria-controls="kb-filter-panel" data-testid="kb-filter-toggle" onClick={() => setFiltersOpen(open => !open)}>
              {translate('knowledge.filters')}
              {filterCount > 0 && <span className="ic-count-pill accent-pill">{filterCount}</span>}
            </button>
          )}
          {tab === 'memories' && (
            <div className="ic-tab-group" role="tablist" aria-label={translate('knowledge.filterByStatus')}>
              {STATUS_FILTERS.map(f => (
                <button
                  key={f.value || 'all'}
                  type="button"
                  role="tab"
                  aria-selected={memFilterStatus === f.value}
                  title={f.value === '' ? translate('knowledge.allUnarchivedMemoriesSeeArchivedFor') : undefined}
                  className={`ic-tab-btn ${memFilterStatus === f.value ? 'active' : ''}`}
                  onClick={() => setMemFilterStatus(f.value)}
                >
                  {f.label}
                  <span className="ic-kb-count">{countOf(statusCounts[f.value], memLoaded, memError && memories.length === 0)}</span>
                </button>
              ))}
            </div>
          )}
          {!phone && filters}
        </div>
        <div className="ic-kb-filter-panel" id="kb-filter-panel" hidden={phone && !filtersOpen}>
          {phone && subtitle}
          {phone && filters}
          {tab === 'memories' && !isolated && memories.length > 0 && (
            <div className="ic-kb-overview" data-testid="kb-memory-overview">
              <span className="ic-kb-overview-item" data-testid="kb-memory-overview-visible" title={memoryTotalsTitle(overview)}><strong>{memoryCountSummary(overview).visible}</strong> {translate('knowledge.memories3')}</span>
              <span className="ic-kb-overview-item">{translate('common.global')} {overview.byScope.global}</span>
              <span className="ic-kb-overview-item">{translate('common.project')} {overview.byScope.project}</span>
              <span className="ic-kb-overview-item">Agent {overview.byScope.agent}</span>
              {overview.byScope.other > 0 && (
                <span className="ic-kb-overview-item warn" title={translate('knowledge.legacyScopesSuchAsChiefAre')}>{translate('knowledge.legacyScope')} {overview.byScope.other}</span>
              )}
              <span className="ic-kb-overview-item">{translate('common.archived')} {overview.archived}</span>
              <span
                className="ic-kb-overview-item"
                data-testid="kb-memory-overview-chars"
                title={translate('knowledge.totalActiveMemoryIndexEachSession', { maxItems: homeBudget.maxItems, second: homeBudget.maxChars.toLocaleString(localeTag()) })}
              >
                {translate('knowledge.available')} {overview.injectable} {translate('knowledge.entries')} {overview.injectableChars.toLocaleString(localeTag())} {translate('agents.characters')}
              </span>
              <span className="ic-kb-overview-item ic-kb-overview-budget">
                {translate('knowledge.sessionLimit')} {homeBudget.maxItems} {translate('knowledge.entries2')} {homeBudget.maxChars.toLocaleString(localeTag())} {translate('agents.characters')}
              </span>
            </div>
          )}
        </div>

        </>}
        {tab === 'memories' && !showInbox && pickedList.length > 0 && (
          <div className="ic-kb-batch" role="toolbar" aria-label={translate('knowledge.bulkActions')} data-testid="kb-batch-bar">
            <span className="ic-kb-batch-count">{translate('common.selected')} {pickedList.length} {translate('diagnostics.entries')}</span>
            {pickedArchivable > 0 && (
              <button type="button" className="ic-btn sm" disabled={busy} onClick={() => setArchived([...picked], true)} data-testid="kb-batch-archive">
                <Archive size={13} />
                {translate('common.archive')} {pickedArchivable}
              </button>
            )}
            {pickedRestorable > 0 && (
              <button type="button" className="ic-btn sm" disabled={busy} onClick={() => setArchived([...picked], false)} data-testid="kb-batch-restore">
                <ArchiveRestore size={13} />
                {translate('common.restore')} {pickedRestorable}
              </button>
            )}
            <button type="button" className="ic-btn sm" disabled={busy || pickedList.length < 2} onClick={openMerge} title={pickedList.length < 2 ? translate('knowledge.selectAtLeastTwo') : translate('knowledge.previewTheMergedDraftBeforeSaving')} data-testid="kb-batch-merge">
              <Combine size={13} />
              {translate('knowledge.merge')}
            </button>
            <button type="button" className="ic-btn sm ghost" onClick={() => setPicked(new Set())}>{translate('knowledge.deselect')}</button>
          </div>
        )}

        {tab === 'memories' && !showInbox && memError && (
          <LoadFailed title={translate('knowledge.memoriesLoadFailed')} error={memError} stale={memories.length > 0}
            busy={loading} onRetry={loadData} testId="memories-load-failed" />
        )}
        {tab === 'documents' && docError && (
          <LoadFailed title={translate('knowledge.documentsLoadFailed')} error={docError} stale={docPaged.items.length > 0}
            busy={docLoading} onRetry={() => setDocRevision(v => v + 1)} testId="documents-load-failed" />
        )}

        {tab === 'memories' && !showInbox && (
          visibleMemories.length === 0 ? (
            memories.length === 0 && memError ? null
              : !memLoaded ? <LoadingState testId="memories-loading" />
              : memories.length === 0
              ? renderEmpty(translate('knowledge.noMemoriesYet'), translate('knowledge.recordArchitectureDecisionsConventionsAndLessons'), openNewMemory, translate('knowledge.addFirstMemory'))
              : renderEmpty(
                viewingArchived ? translate('knowledge.noArchivedMemories') : translate('knowledge.noMatchingMemories'),
                viewingArchived ? translate('knowledge.archivedMemoriesStayOutOfContext') : translate('knowledge.tryAnotherKeywordOrFilter'),
                extraFilters || memFilterStatus || query ? () => {
                  setMemFilterStatus('')
                  setMemFilterCategory('')
                  setMemFilterScope('')
                  setMemFilterOwner('')
                  setQuery('')
                } : null,
                translate('common.clearFilters'),
                false,
                viewingArchived ? 'memories' : 'search',
              )
          ) : (
            <>
              <div className="ic-kb-list" data-testid="kb-memory-list">
                {memPaged.items.map(m => {
                  const st = STATUS_META[m.status] || { label: m.status, tone: '' }
                  const owner = ownerOf(m)
                  return (
                    <div key={m.id} className={`ic-kb-item ${picked.has(m.id) ? 'is-picked' : ''} ${isArchived(m) ? 'is-archived' : ''}`} data-memory-id={m.id}>
                      <label className="ic-kb-pick" title={translate('knowledge.selectForArchiveOrMerge')}>
                        <input
                          type="checkbox"
                          checked={picked.has(m.id)}
                          onChange={() => togglePick(m.id)}
                          aria-label={translate('knowledge.selectMemory', { title: m.title })}
                        />
                      </label>
                      <button type="button" className="ic-kb-row" onClick={() => openDetail('memory', m.id)}>
                        <span className="ic-kb-row-head">
                          <span className="ic-kb-row-title">{m.title}</span>
                          <OwnerBadge owner={owner} />
                          {isArchived(m)
                            ? <span className="ic-badge" data-testid="kb-archived-badge">{translate('common.archived')}</span>
                            : <span className={`ic-badge ${st.tone}`}>{st.label}</span>}
                        </span>
                        <span className="ic-kb-row-summary">{summarize(m.content, 200, { title: m.title }) || translate('knowledge.noContent')}</span>
                        <span className="ic-kb-row-meta">
                          <span>{CATEGORY_LABEL[m.category] || m.category}</span>
                          {m.mergedFrom?.length > 0 && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>{translate('knowledge.mergedFrom')} {m.mergedFrom.length} {translate('diagnostics.entries')}</span>
                            </>
                          )}
                          <span className="ic-kb-row-time">{formatShanghaiTime(m.updatedAt)}</span>
                        </span>
                      </button>
                    </div>
                  )
                })}
              </div>
              <KbPager
                paged={memPaged}
                onPage={setMemPage}
                onPageSize={n => { setPageSize(normalizePageSize(n)); setMemPage(1); setDocPage(1) }}
                testId="kb-memory-pager"
              />
            </>
          )
        )}

        {showArtifacts && !loading && published && (
          <ArtifactCenter groups={artifactGroups} published={published} filter={artifactFilter} projectName={projectName} query={query} sortOrder={sortOrder} openDetail={openDetail} notify={notify} />
        )}
        {tab === 'documents' && (
          docPaged.items.length === 0 ? (
            docError ? null
            : docPaged.documentCount === null ? <LoadingState testId="documents-loading" />
            : docLoading ? <div className="ic-muted" role="status">{translate('common.loading')}</div>
            : docPaged.documentCount === 0
              ? renderEmpty(translate('knowledge.noDocumentsYet'), '', openNewDoc, translate('knowledge.newDocument'), true, 'documents')
              : renderEmpty(translate('knowledge.noMatchingDocuments'), translate('knowledge.tryAnotherKeyword'), null, '', false, 'search')
          ) : (
            <>
            <div className="ic-kb-list" data-testid="kb-document-list" aria-busy={docLoading}>
              {docPaged.items.map(doc => (
                <button key={doc.id} type="button" className="ic-kb-row" onClick={() => openDetail('document', doc.id)}>
                  <span className="ic-kb-row-head">
                    <span className="ic-kb-row-title">{doc.title}</span>
                    <span className="ic-badge">{DOC_KIND_LABEL[doc.kind] || doc.kind || translate('knowledge.document')}</span>
                  </span>
                  <span className="ic-kb-row-summary">{doc.snippet || summarize(doc.summary, 200, { title: doc.title }) || translate('knowledge.emptyDocument')}</span>
                  <span className="ic-kb-row-meta">
                    <span>{projectName(doc.projectId) || translate('knowledge.workspaceWide')}</span>
                    <span className="ic-kb-row-time">{formatShanghaiTime(doc.updatedAt)}</span>
                  </span>
                </button>
              ))}
            </div>
            <KbPager
              paged={docPaged}
              onPage={setDocPage}
              onPageSize={n => { setPageSize(normalizePageSize(n)); setMemPage(1); setDocPage(1) }}
              label={translate('knowledge.docs')}
              testId="kb-document-pager"
            />
            </>
          )
        )}
      </div>

      {/* Detail drawer (read-only; edit opens the separate form) */}
      {detailPresence.mounted && detailItem && detailSel && (
        <div
          className={`ic-drawer-backdrop${detailPresence.closing ? ' is-closing' : ''}`}
          data-presence={detailPresence.closing ? 'closing' : 'open'}
          inert={detailPresence.closing ? true : undefined}
          onClick={closeDetail}
        >
          <aside
            ref={detailRef}
            className={`ic-drawer ic-kb-drawer${detailPresence.closing ? ' is-closing' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-label={detailSel.type === 'memory' ? translate('knowledge.memoryDetails') : translate('knowledge.documentDetails')}
            data-testid="kb-detail-drawer"
            data-presence={detailPresence.closing ? 'closing' : 'open'}
            onAnimationEnd={detailPresence.onAnimationEnd}
            onClick={e => e.stopPropagation()}
          >
            <div className="ic-modal-head">
              <div style={{ minWidth: 0, flex: 1 }}>
                <div className="ic-row" style={{ marginBottom: '6px', gap: '6px' }}>
                  {detailSel.type === 'memory' ? (
                    <>
                      <span className={`ic-badge ${(STATUS_META[detailItem.status] || {}).tone || ''}`}>
                        {(STATUS_META[detailItem.status] || {}).label || detailItem.status}
                      </span>
                      <span className="ic-badge">{CATEGORY_LABEL[detailItem.category] || detailItem.category}</span>
                      <OwnerBadge owner={ownerOf(detailItem)} testId="kb-drawer-owner" />
                      {isArchived(detailItem) && <span className="ic-badge">{translate('knowledge.archivedExcluded')}</span>}
                    </>
                  ) : (
                    <>
                      <span className="ic-badge">{DOC_KIND_LABEL[detailItem.kind] || detailItem.kind || translate('knowledge.document')}</span>
                      <span className="ic-badge">{projectName(detailItem.projectId) || translate('knowledge.workspaceWide')}</span>
                    </>
                  )}
                </div>
                <h2 className="ic-doc-title">{detailItem.title}</h2>
                <div className="ic-hint">{translate('docRefCard.updated')} {formatShanghaiTime(detailItem.updatedAt)}</div>
              </div>
              <button type="button" className="ic-btn icon ghost" data-autofocus onClick={closeDetail} aria-label={translate('knowledge.closeDetails')}>
                <X size={16} />
              </button>
            </div>

            <div className="ic-kb-actions">
              {detailSel.type === 'memory' && detailItem.status === 'pending' && (
                <>
                  <button type="button" className="ic-btn primary sm" onClick={() => reviewMemory(detailItem, 'approved')}>
                    <Check size={13} />
                    {translate('knowledge.approve')}
                  </button>
                  <button type="button" className="ic-btn sm" onClick={() => reviewMemory(detailItem, 'rejected')}>
                    {translate('knowledge.reject')}
                  </button>
                </>
              )}
              <button
                type="button"
                className="ic-btn sm"
                onClick={() => copyBody(detailItem.content, detailSel.type === 'memory' ? translate('knowledge.memoryText') : translate('knowledge.documentText'))}
              >
                <Copy size={13} />
                {translate('common.copy')}
              </button>
              <button
                type="button"
                className="ic-btn sm"
                disabled={detailSel.type === 'memory' && workerMemory(detailItem)}
                title={detailSel.type === 'memory' && workerMemory(detailItem) ? translate('memory.readOnly') : undefined}
                onClick={() => (detailSel.type === 'memory' ? openEditMemory(detailItem) : openEditDoc(detailItem))}
              >
                <Pencil size={13} />
                {translate('common.edit')}
              </button>
              {detailSel.type === 'memory' && isArchived(detailItem) && (
                <button type="button" className="ic-btn sm" disabled={busy} onClick={() => setArchived([detailItem.id], false)} data-testid="kb-drawer-restore">
                  <ArchiveRestore size={13} />
                  {translate('common.restore')}
                </button>
              )}
              {detailSel.type === 'memory' && !isArchived(detailItem) && detailItem.status !== 'pending' && (
                <button type="button" className="ic-btn sm" disabled={busy} onClick={() => setArchived([detailItem.id], true)} title={translate('knowledge.excludeFromAllSessionsUntilRestored')} data-testid="kb-drawer-archive">
                  <Archive size={13} />
                  {translate('common.archive')}
                </button>
              )}
              <span style={{ flex: 1 }} />
              {detailSel.type === 'document' && (confirmDelete ? (
                <>
                  <button
                    type="button"
                    className="ic-btn sm danger"
                    onClick={() => removeDoc(detailItem.id)}
                  >
                    <Trash2 size={13} />
                    {translate('common.confirmDelete')}
                  </button>
                  <button type="button" className="ic-btn sm ghost" onClick={() => setConfirmDelete(false)}>{translate('common.cancel')}</button>
                </>
              ) : (
                <button type="button" className="ic-btn sm ghost" onClick={() => setConfirmDelete(true)}>
                  <Trash2 size={13} style={{ color: 'var(--ic-danger)' }} />
                  {translate('common.delete')}
                </button>
              ))}
            </div>

            <div className="ic-modal-body">
              {detailSel.type === 'memory' && detailItem.mergedFrom?.length > 0 && (
                <div className="ic-hint ic-kb-merged-from" data-testid="kb-merged-from">
                  {translate('knowledge.mergedFrom2')}{detailItem.mergedFrom.map(id => {
                    const src = memories.find(x => x.id === id)
                    return (
                      <button key={id} type="button" className="ic-kb-merged-link" disabled={!src} onClick={() => src && openDetail('memory', id)} title={src ? src.title : translate('knowledge.originalDeleted')}>
                        {src ? src.title : translate('knowledge.deleted', { id })}
                      </button>
                    )
                  })}
                </div>
              )}
              <div className="ic-kb-reader">
                {detailItem.content ? (
                  <RichContent
                    content={detailItem.content}
                    baseDir={detailSel.type === 'memory' ? '' : detailItem.baseDir || ''}
                    projectId={
                      detailSel.type === 'memory'
                        ? (detailItem.scope === 'project' ? detailItem.scopeId : (activeProject?.id || ''))
                        : (detailItem.projectId || activeProject?.id || '')
                    }
                    notify={notify}
                  />
                ) : (
                  <div className="ic-hint">{translate('knowledge.empty')}</div>
                )}
              </div>
            </div>
          </aside>
        </div>
      )}

      {/* Memory Modal */}
      {memPresence.mounted && (
        <div
          className={`ic-backdrop${memPresence.closing ? ' is-closing' : ''}`}
          data-presence={memPresence.closing ? 'closing' : 'open'}
          inert={memPresence.closing ? true : undefined}
          onClick={closeMemory}
        >
          <div
            ref={memModalRef}
            className={`ic-modal${memPresence.closing ? ' is-closing' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-label={translate('knowledge.saveMemory')}
            data-testid="kb-memory-modal"
            data-presence={memPresence.closing ? 'closing' : 'open'}
            onAnimationEnd={memPresence.onAnimationEnd}
            onClick={e => e.stopPropagation()}
          >
            <div className="ic-modal-head">
              <div className="ic-modal-title"><OrbitSparkIcon size={16} /><span>{memForm.id ? translate('knowledge.editMemory') : translate('knowledge.addMemory')}</span></div>
              <button type="button" className="ic-btn icon ghost" onClick={closeMemory}><X size={16} /></button>
            </div>
            <form onSubmit={saveMemory}>
              <div className="ic-modal-body">
                <div className="ic-grid-2">
                  <div className="ic-field">
                    <label className="ic-label">{translate('knowledge.scope')}</label>
                    <select className="ic-select" value={memForm.scope} onChange={e => setMemForm(f => ({ ...f, scope: e.target.value, scopeId: '' }))}>
                      <option value="">{translate('knowledge.entireWorkspace')}</option>
                      <option value="project">{translate('knowledge.specificProject')}</option>
                      <option value="agent">{translate('knowledge.specificAgent')}</option>
                    </select>
                  </div>
                  <div className="ic-field">
                    <label className="ic-label">{translate('knowledge.category')}</label>
                    <select className="ic-select" value={memForm.category} onChange={e => setMemForm(f => ({ ...f, category: e.target.value }))}>
                      {MEMORY_CATEGORIES.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
                      {!MEMORY_CATEGORIES.some(c => c.value === memForm.category) && (
                        <option value={memForm.category}>{CATEGORY_LABEL[memForm.category] || memForm.category}</option>
                      )}
                    </select>
                  </div>
                </div>
                {memForm.scope === 'project' && (
                  <div className="ic-field">
                    <label className="ic-label">{translate('knowledge.projectOwner')}</label>
                    <select className="ic-select" value={memForm.scopeId} onChange={e => setMemForm(f => ({ ...f, scopeId: e.target.value }))}>
                      <option value="">{translate('knowledge.selectProject')}</option>
                      {projects.map(p => <option key={p.id} value={p.id}>{p.displayName || p.name}</option>)}
                    </select>
                  </div>
                )}
                {memForm.scope === 'agent' && (
                  <div className="ic-field">
                    <label className="ic-label">{translate('knowledge.agentOwner')}</label>
                    <select className="ic-select" value={memForm.scopeId} onChange={e => setMemForm(f => ({ ...f, scopeId: e.target.value }))}>
                      <option value="">{translate('knowledge.selectAgent')}</option>
                      {agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select>
                  </div>
                )}
                <div className="ic-field">
                  <label className="ic-label">{translate('knowledge.title')}</label>
                  <input className="ic-input" value={memForm.title} onChange={e => setMemForm(f => ({ ...f, title: e.target.value }))} required {...imeGuardProps()} />
                </div>
                <div className="ic-field">
                  <label className="ic-label">{translate('knowledge.content')}</label>
                  <textarea className="ic-textarea" rows={8} value={memForm.content} onChange={e => setMemForm(f => ({ ...f, content: e.target.value }))} required {...imeGuardProps()} />
                </div>
              </div>
              <div className="ic-modal-foot">
                <button type="button" className="ic-btn" onClick={closeMemory}>{translate('common.cancel')}</button>
                <BusyButton type="submit" className="primary" busy={memSaving} icon={Save} label={translate('knowledge.saveMemory')} />
              </div>
            </form>
          </div>
        </div>
      )}

      {discardDialog}

      {/* #62 Merge draft: nothing is written until the person confirms; sources are kept unless chosen otherwise */}
      {mergePresence.mounted && shownMergeDraft && (
        <div
          className={`ic-backdrop${mergePresence.closing ? ' is-closing' : ''}`}
          data-presence={mergePresence.closing ? 'closing' : 'open'}
          inert={mergePresence.closing ? true : undefined}
          onClick={() => !busy && setMergeDraft(null)}
        >
          <div
            ref={mergeModalRef}
            className={`ic-modal wide${mergePresence.closing ? ' is-closing' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-label={translate('knowledge.mergeMemories')}
            data-testid="kb-merge-modal"
            data-presence={mergePresence.closing ? 'closing' : 'open'}
            onAnimationEnd={mergePresence.onAnimationEnd}
            onClick={e => e.stopPropagation()}
          >
            <div className="ic-modal-head">
              <div className="ic-modal-title"><Combine size={16} /><span>{translate('knowledge.merge2')} {shownMergeDraft.mergedFrom.length} {translate('knowledge.memories3')}</span></div>
              <button type="button" className="ic-btn icon ghost" onClick={() => setMergeDraft(null)} disabled={busy} aria-label={translate('common.close')}><X size={16} /></button>
            </div>
            <form onSubmit={confirmMerge}>
              <div className="ic-modal-body">
                <div className="ic-hint">
                  {translate('knowledge.draftCombinesEntriesByUpdateTime')}<OwnerBadge owner={ownerOf(shownMergeDraft)} testId="kb-merge-owner" />
                </div>
                {shownMergeDraft.mixedScope && (
                  <div className="ic-hint ic-kb-warn-text">{translate('knowledge.ownersDifferTheLatestEntrySets')}</div>
                )}
                <div className="ic-field">
                  <label className="ic-label">{translate('knowledge.title')}</label>
                  <input className="ic-input" value={shownMergeDraft.title} onChange={e => setMergeDraft(d => d && ({ ...d, title: e.target.value }))} required {...imeGuardProps()} />
                </div>
                <div className="ic-field">
                  <div className="ic-between">
                    <label className="ic-label">{translate('knowledge.mergedContent')}</label>
                    <span className={`ic-hint ${shownMergeDraft.content.trim().length > MAX_MEMORY_CONTENT ? 'ic-kb-warn-text' : ''}`} data-testid="kb-merge-length">
                      {shownMergeDraft.content.trim().length} / {MAX_MEMORY_CONTENT} {translate('chat.chars')}
                    </span>
                  </div>
                  <textarea className="ic-textarea" rows={12} value={shownMergeDraft.content} onChange={e => setMergeDraft(d => d && ({ ...d, content: e.target.value }))} required {...imeGuardProps()} />
                </div>
                <fieldset className="ic-kb-merge-sources">
                  <legend className="ic-label">{translate('knowledge.originals')}{shownMergeDraft.mergedFrom.join(translate('punctuation.list'))}{translate('punctuation.close')}</legend>
                  <label><input type="radio" name="merge-src" checked={mergeSourceAction === 'keep'} onChange={() => setMergeSourceAction('keep')} /> {translate('knowledge.keepOriginalsDefault')}</label>
                  <label><input type="radio" name="merge-src" checked={mergeSourceAction === 'archive'} onChange={() => setMergeSourceAction('archive')} /> {translate('knowledge.archiveOriginalsExcludedRecoverable')}</label>
                </fieldset>
              </div>
              <div className="ic-modal-foot">
                <button type="button" className="ic-btn" onClick={() => setMergeDraft(null)} disabled={busy}>{translate('common.cancel')}</button>
                <button
                  type="submit"
                  className="ic-btn primary"
                  disabled={busy || !shownMergeDraft.title.trim() || !shownMergeDraft.content.trim() || shownMergeDraft.content.trim().length > MAX_MEMORY_CONTENT}
                  data-testid="kb-merge-confirm"
                >
                  {translate('knowledge.saveMergedMemory')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Document Modal */}
      {docPresence.mounted && (
        <div
          className={`ic-backdrop${docPresence.closing ? ' is-closing' : ''}`}
          data-presence={docPresence.closing ? 'closing' : 'open'}
          inert={docPresence.closing ? true : undefined}
          onClick={closeDoc}
        >
          <div
            ref={docModalRef}
            className={`ic-modal wide${docPresence.closing ? ' is-closing' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-label={translate('knowledge.editDocument')}
            data-testid="kb-doc-modal"
            data-presence={docPresence.closing ? 'closing' : 'open'}
            onAnimationEnd={docPresence.onAnimationEnd}
            onClick={e => e.stopPropagation()}
          >
            <div className="ic-modal-head">
              <div className="ic-modal-title"><BookOpen size={16} /><span>{docForm.id ? translate('knowledge.editDocument') : translate('knowledge.newDocument')}</span></div>
              <button type="button" className="ic-btn icon ghost" onClick={closeDoc}><X size={16} /></button>
            </div>
            <form onSubmit={saveDoc}>
              <div className="ic-modal-body">
                <div className="ic-grid-2">
                  <div className="ic-field">
                    <label className="ic-label">{translate('knowledge.title')}</label>
                    <input className="ic-input" value={docForm.title} onChange={e => setDocForm(f => ({ ...f, title: e.target.value }))} required {...imeGuardProps()} />
                  </div>
                  <div className="ic-field">
                    <label className="ic-label">{translate('common.projectOwner')}</label>
                    <select className="ic-select" value={docForm.projectId} onChange={e => setDocForm(f => ({ ...f, projectId: e.target.value }))}>
                      <option value="">{translate('knowledge.workspaceWide')}</option>
                      {projects.map(p => <option key={p.id} value={p.id}>{p.displayName || p.name}</option>)}
                    </select>
                  </div>
                </div>
                <div className="ic-field">
                  <div className="ic-between">
                    <label className="ic-label">{translate('knowledge.markdownBodyPasteOrDropFiles', { size: formatAttachmentLimit() })}</label>
                    <div className="ic-row" style={{ gap: '6px' }}>
                      <input
                        ref={docFileInputRef}
                        type="file"
                        accept={ATTACHMENT_ACCEPT}
                        multiple
                        style={{ display: 'none' }}
                        onChange={e => {
                          if (e.target.files?.length) insertDocImages(e.target.files)
                          e.target.value = ''
                        }}
                      />
                      <button
                        type="button"
                        className="ic-btn sm"
                        disabled={docUploading}
                        onClick={() => docFileInputRef.current?.click()}
                      >
                        <ImagePlus size={13} />
                        {docUploading ? translate('knowledge.uploading') : translate('knowledge.insertAttachment')}
                      </button>
                      <button
                        type="button"
                        className={`ic-btn sm ${docPreviewMode ? 'primary' : ''}`}
                        onClick={() => setDocPreviewMode(v => !v)}
                      >
                        <Eye size={13} />
                        {docPreviewMode ? translate('knowledge.backToEditor') : translate('knowledge.previewLayout')}
                      </button>
                    </div>
                  </div>
                  {docPreviewMode ? (
                    <div className="ic-card" style={{ minHeight: '220px', maxHeight: '360px', overflowY: 'auto' }}>
                      {docForm.content ? (
                        <RichContent
                          content={docForm.content}
                          baseDir={docForm.baseDir || ''}
                          projectId={docForm.projectId || activeProject?.id || ''}
                          notify={notify}
                        />
                      ) : (
                        <div className="ic-hint">{translate('knowledge.emptyPreview')}</div>
                      )}
                    </div>
                  ) : (
                    <textarea
                      className="ic-textarea ic-mono"
                      rows={10}
                      value={docForm.content}
                      onChange={e => setDocForm(f => ({ ...f, content: e.target.value }))}
                      {...imeGuardProps()}
                      onPaste={e => {
                        const files = Array.from(e.clipboardData?.files || [])
                        if (files.length > 0) {
                          e.preventDefault()
                          insertDocImages(files)
                        }
                      }}
                      onDragOver={e => {
                        if (Array.from(e.dataTransfer?.types || []).includes('Files')) e.preventDefault()
                      }}
                      onDrop={e => {
                        if (e.dataTransfer?.files?.length) {
                          e.preventDefault()
                          insertDocImages(e.dataTransfer.files)
                        }
                      }}
                    />
                  )}
                </div>
              </div>
              <div className="ic-modal-foot">
                <button type="button" className="ic-btn" onClick={closeDoc}>{translate('common.cancel')}</button>
                <BusyButton type="submit" className="primary" busy={docSaving} icon={Save} label={translate('knowledge.saveDocument')} />
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  )
}
