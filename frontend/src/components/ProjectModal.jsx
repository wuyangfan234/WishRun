import { kernelText } from '../lib/i18n/kernel.js'
import { localeTag, t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useRef, useState } from 'react'
import { Folder, FolderGit2, FolderOpen, GitBranch, Github, Lock, RefreshCw, X } from 'lucide-react'
import { OrbitPlusIcon } from './Icons.jsx'
import { PROJECT_ACCENTS, resetProjectAvatar, rpc, uploadProjectAvatar } from '../lib/api.js'
import { usePresence } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import useDialogFocus from './useDialogFocus.js'
import useBackdropDismiss from './useBackdropDismiss.js'
import useHoldPage, { isChanged } from './useHoldPage.js'
import BusyButton from './BusyButton.jsx'
import DirectoryPickerModal from './DirectoryPickerModal.jsx'
import NumberField from './NumberField.jsx'
import { AgentChoice } from './FormChoice.jsx'
import { Checkbox } from './affectui/checkbox-clean.tsx'
import ProjectAvatarPicker from './ProjectAvatarPicker.jsx'

// #60 New-project wizard: four sources in one dialog, defaults derived, Enter all the way.
//   github-list — repos of the local `gh` login (list-github-repos); falls back to typing a repo in place
//   github      — type owner/repo or URL, cloned under the default clone root
//   local       — bind an existing Git repository
//   workspace   — plain folder project (no git, created if missing)
const SOURCES = [
  { id: 'github-list', get label() { return translate('project.githubList') }, icon: Github },
  { id: 'github', get label() { return translate('project.enterRepo') }, icon: GitBranch },
  { id: 'local', get label() { return translate('project.localRepo') }, icon: FolderGit2 },
  { id: 'workspace', get label() { return translate('project.folderWorkspace') }, icon: Folder },
]

const baseName = p => String(p || '').split(/[\\/]/).filter(Boolean).pop() || ''
const repoNameOf = raw => {
  const text = String(raw || '').trim().replace(/\.git$/i, '').replace(/\/+$/, '')
  const m = text.match(/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/)
  return m ? m[2] : ''
}
const fmtUpdated = iso => {
  const t = Date.parse(iso || '')
  if (!Number.isFinite(t)) return ''
  return new Date(t).toLocaleDateString(localeTag(), { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
}

export default function ProjectModal({
  open,
  project = null,
  agents = [],
  defaultCloneRoot = '',
  onSaved,
  onClose,
  notify,
}) {
  const isEdit = Boolean(project?.id)
  const isWorkspaceEdit = isEdit && project?.mode === 'workspace'
  const [sourceMode, setSourceMode] = useState('github-list')
  const [name, setName] = useState('')
  const [nameTouched, setNameTouched] = useState(false)
  const [displayName, setDisplayName] = useState('')
  const [accent, setAccent] = useState(PROJECT_ACCENTS[0])
  const [repoPath, setRepoPath] = useState('')
  const [githubRepo, setGithubRepo] = useState('')
  const [cloneParentDir, setCloneParentDir] = useState(defaultCloneRoot || '')
  const [defaultBranch, setDefaultBranch] = useState('')
  const [testCommand, setTestCommand] = useState('')
  const [testTimeoutSec, setTestTimeoutSec] = useState('')
  const [description, setDescription] = useState('')
  const [ownerAgentId, setOwnerAgentId] = useState('')
  const [reviewerAgentId, setReviewerAgentId] = useState('')
  const [autoDispatch, setAutoDispatch] = useState(true)
  const [autoAnswerRoutine, setAutoAnswerRoutine] = useState(false)
  const [autoReviewAfterGate, setAutoReviewAfterGate] = useState(true)
  const [autoReworkOnChangesRequested, setAutoReworkOnChangesRequested] = useState(true)
  const [autoMergeAfterReview, setAutoMergeAfterReview] = useState(false)
  const [requireHumanForDeploy, setRequireHumanForDeploy] = useState(true)
  const [requireUiConfirm, setRequireUiConfirm] = useState(false)
  const [pendingAvatarFile, setPendingAvatarFile] = useState(null)
  const [pendingAvatarReset, setPendingAvatarReset] = useState(false)
  const [avatarError, setAvatarError] = useState('')
  const { mounted, closing, onAnimationEnd } = usePresence(open, 150, 'ic-modal-exit')
  const [saving, setSaving] = useState(false)
  const submittingRef = useRef(false)
  const [pickerTarget, setPickerTarget] = useState(null)
  // GitHub list state
  const [query, setQuery] = useState('')
  const [gh, setGh] = useState({ loading: false, ok: null, repos: [], total: 0, hasMore: false, code: '', remedy: '', loginCommand: 'gh auth login' })
  const [highlight, setHighlight] = useState(0)
  const [selectedRepo, setSelectedRepo] = useState('')
  const ghSeq = useRef(0)
  const wasOpenRef = useRef(false)
  const initProjectIdRef = useRef('')
  const backdropArmedAtRef = useRef(0)
  // #481 Everything the user can change, compared with what the dialog was opened with. Closing it and loading a new
  // frontend ask the same question.
  const form = {
    name, displayName, accent, repoPath, githubRepo, cloneParentDir, defaultBranch, testCommand, testTimeoutSec, description,
    ownerAgentId, reviewerAgentId, autoDispatch, autoAnswerRoutine, autoReviewAfterGate, autoReworkOnChangesRequested, autoMergeAfterReview, requireHumanForDeploy, requireUiConfirm,
    selectedRepo, pendingAvatarFile, pendingAvatarReset,
  }
  const initialRef = useRef(form)
  const isDirty = isChanged(form, initialRef.current)
  useHoldPage(`project-form:${project?.id || 'new'}`, open && isDirty) // #481 another source hides the fields of this one
  const dismissRef = useRef(null)
  // Focus in on open, Tab trap, focus back to the trigger on close. Esc keeps its own handler below; the nested
  // directory picker registers on the same stack, so Tab there stays in the picker.
  const dialogRef = useRef(null)
  useDialogFocus(dialogRef, { open, cycleTab: true })
  const backdrop = useBackdropDismiss(() => dismissRef.current?.())
  useBackLayer(open, LAYER.dialog, () => dismissRef.current())
  dismissRef.current = () => {
    if (saving) return
    if (!isDirty) {
      onClose?.()
      return
    }
    const now = Date.now()
    if (now - backdropArmedAtRef.current < 4000) {
      backdropArmedAtRef.current = 0
      onClose?.()
      return
    }
    backdropArmedAtRef.current = now
    notify?.(translate('project.unsavedProjectClickOutsideAgainOr'), 'info')
  }

  useEffect(() => {
    if (!open || pickerTarget) return undefined
    const onKey = e => {
      if (e.key === 'Escape' && !e.defaultPrevented && !saving) {
        e.preventDefault()
        dismissRef.current?.()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, pickerTarget, saving])

  // Reset form strictly on `open: false -> true` or switching target project; SSE updates to `agents`
  // or `defaultCloneRoot` while typing must NEVER wipe the form.
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      initProjectIdRef.current = ''
      backdropArmedAtRef.current = 0
      return
    }
    const projKey = String(project?.id || '')
    if (wasOpenRef.current && initProjectIdRef.current === projKey) return
    wasOpenRef.current = true
    initProjectIdRef.current = projKey
    backdropArmedAtRef.current = 0
    setSourceMode(!project ? 'github-list' : project.mode === 'workspace' ? 'workspace' : 'local')
    setNameTouched(isEdit)
    setPickerTarget(null)
    setQuery('')
    setHighlight(0)
    setAvatarError('')
    const initial = initialRef.current = {
      name: project?.name || '',
      displayName: project?.displayName || project?.name || '',
      accent: project?.accent || PROJECT_ACCENTS[0],
      repoPath: project?.repoPath || '',
      githubRepo: project?.githubRepo || '',
      cloneParentDir: defaultCloneRoot || '',
      defaultBranch: project ? project.defaultBranch || 'main' : '',
      testCommand: project?.testCommand || '',
      testTimeoutSec: project?.testTimeoutSec ? String(project.testTimeoutSec) : '',
      description: project?.description || '',
      ownerAgentId: (project ? project.ownerAgentId : agents.find(a => a.role === 'builder')?.id) || '',
      reviewerAgentId: (project ? project.reviewerAgentId : agents.find(a => a.role === 'reviewer')?.id) || '',
      autoDispatch: project?.autoDispatch !== false,
      autoAnswerRoutine: Boolean(project?.autoAnswerRoutine),
      autoReviewAfterGate: project ? Boolean(project.autoReviewAfterGate) : true,
      autoReworkOnChangesRequested: project ? Boolean(project.autoReworkOnChangesRequested) : true,
      autoMergeAfterReview: Boolean(project?.autoMergeAfterReview),
      requireHumanForDeploy: project?.requireHumanForDeploy !== false,
      requireUiConfirm: Boolean(project?.requireUiConfirm),
      selectedRepo: '',
      pendingAvatarFile: null,
      pendingAvatarReset: false,
    }
    setName(initial.name)
    setDisplayName(initial.displayName)
    setAccent(initial.accent)
    setRepoPath(initial.repoPath)
    setGithubRepo(initial.githubRepo)
    setCloneParentDir(initial.cloneParentDir)
    setDefaultBranch(initial.defaultBranch)
    setTestCommand(initial.testCommand)
    setTestTimeoutSec(initial.testTimeoutSec)
    setDescription(initial.description)
    setOwnerAgentId(initial.ownerAgentId)
    setReviewerAgentId(initial.reviewerAgentId)
    setAutoDispatch(initial.autoDispatch)
    setAutoAnswerRoutine(initial.autoAnswerRoutine)
    setAutoReviewAfterGate(initial.autoReviewAfterGate)
    setAutoReworkOnChangesRequested(initial.autoReworkOnChangesRequested)
    setAutoMergeAfterReview(initial.autoMergeAfterReview)
    setRequireHumanForDeploy(initial.requireHumanForDeploy)
    setRequireUiConfirm(initial.requireUiConfirm)
    setSelectedRepo(initial.selectedRepo)
    setPendingAvatarFile(initial.pendingAvatarFile)
    setPendingAvatarReset(initial.pendingAvatarReset)
  }, [open, project, defaultCloneRoot, agents])

  const loadRepos = async ({ refresh = false, append = false } = {}) => {
    const seq = ++ghSeq.current
    setGh(prev => ({ ...prev, loading: true }))
    try {
      const res = await rpc('list-github-repos', { query, limit: 50, offset: append ? gh.repos.length : 0, refresh })
      if (seq !== ghSeq.current) return
      if (res?.ok) {
        setGh({ loading: false, ok: true, repos: append ? [...gh.repos, ...res.repos] : res.repos, total: res.total, hasMore: res.hasMore, code: '', remedy: '', loginCommand: res.loginCommand || 'gh auth login' })
        if (!append) setHighlight(0)
      } else {
        setGh({ loading: false, ok: false, repos: [], total: 0, hasMore: false, code: res?.code || 'GH_FAILED', remedy: res?.remedy || '', loginCommand: res?.loginCommand || 'gh auth login' })
      }
    } catch (err) {
      if (seq !== ghSeq.current) return
      setGh({ loading: false, ok: false, repos: [], total: 0, hasMore: false, code: 'GH_FAILED', remedy: String(err?.message || err), loginCommand: 'gh auth login' })
    }
  }

  useEffect(() => {
    if (!open || isEdit || sourceMode !== 'github-list') return undefined
    const timer = setTimeout(() => loadRepos(), query ? 250 : 0)
    return () => clearTimeout(timer)
  }, [open, isEdit, sourceMode, query])

  // Name / display name follow the chosen source until the user edits them.
  const derivedName = sourceMode === 'github-list'
    ? (gh.ok === false ? repoNameOf(githubRepo) : repoNameOf(selectedRepo))
    : sourceMode === 'github' ? repoNameOf(githubRepo) : baseName(repoPath)
  const effectiveName = isEdit || nameTouched ? name : (derivedName || name)

  if (!mounted) return null

  const ghFallback = sourceMode === 'github-list' && gh.ok === false
  const visibleRepos = gh.repos
  const isWorkspace = isEdit ? isWorkspaceEdit : sourceMode === 'workspace'

  const commonPayload = () => ({
    name: effectiveName.trim(),
    displayName: displayName.trim() || effectiveName.trim(),
    accent,
    defaultBranch: defaultBranch.trim(),
    testCommand: testCommand.trim(),
    testTimeoutSec: testTimeoutSec.trim() ? Number(testTimeoutSec) : 0,
    description: description.trim(),
    ownerAgentId,
    reviewerAgentId,
    autoDispatch,
    autoAnswerRoutine,
    autoReviewAfterGate,
    autoReworkOnChangesRequested,
    autoMergeAfterReview,
    requireHumanForDeploy,
    requireUiConfirm,
  })

  const handleSubmit = async e => {
    e.preventDefault()
    // Two submit events can arrive before React commits the busy state.
    if (saving || submittingRef.current) return
    // Enter on the GitHub list with nothing picked yet = pick the highlighted repo (second Enter creates).
    if (!isEdit && sourceMode === 'github-list' && !ghFallback && !selectedRepo) {
      const target = visibleRepos[highlight] || visibleRepos[0]
      if (target) setSelectedRepo(target.nameWithOwner)
      else notify?.(gh.loading ? translate('project.loadingGithubRepositories') : translate('project.noMatchesTryAnotherKeywordOr'), 'error')
      return
    }
    submittingRef.current = true
    setSaving(true)
    setAvatarError('')
    try {
      let result
      if (isEdit) {
        if (pendingAvatarFile) {
          await uploadProjectAvatar(project.id, pendingAvatarFile)
          setPendingAvatarFile(null)
        }
        result = await rpc('update-project', {
          id: project.id,
          ...commonPayload(),
          repoPath: repoPath.trim(),
          githubRepo: githubRepo.trim(),
          defaultBranch: defaultBranch.trim() || 'main',
        })
        if (pendingAvatarReset && !pendingAvatarFile) {
          const cleared = await resetProjectAvatar(project.id)
          const state = await rpc('get-state', {})
          result = { ...result, project: cleared.project || result.project, state }
        }
        notify?.(translate('project.projectUpdated'), 'success')
      } else if (sourceMode === 'github-list' || sourceMode === 'github') {
        const repo = sourceMode === 'github-list' && !ghFallback ? selectedRepo : githubRepo.trim()
        if (!repo) throw new Error(translate('project.enterAGithubRepositoryOwnerRepo'))
        result = await rpc('import-github-project', { ...commonPayload(), githubRepo: repo, mode: 'clone', cloneParentDir: cloneParentDir.trim() })
        notify?.(translate('project.andCreatedProject', { first: result.bound ? translate('project.linkedExistingClone') : translate('project.cloned'), displayName: result.project?.displayName || '' }), 'success')
      } else if (sourceMode === 'local') {
        if (!repoPath.trim()) throw new Error(translate('project.chooseALocalGitRepository'))
        result = await rpc('import-github-project', { ...commonPayload(), mode: 'local', repoPath: repoPath.trim() })
        notify?.(translate('project.createdProject', { displayName: result.project?.displayName || '' }), 'success')
      } else {
        if (!repoPath.trim() && !effectiveName.trim()) throw new Error(translate('project.chooseAFolderOrEnterA'))
        result = await rpc('import-github-project', { ...commonPayload(), mode: 'workspace', repoPath: repoPath.trim() })
        notify?.(translate('project.createdFolderWorkspace', { displayName: result.project?.displayName || '', second: result.repo?.created ? translate('project.newDirectory') : '' }), 'success')
      }
      if (!isEdit && pendingAvatarFile && result?.project?.id) {
        try {
          const uploaded = await uploadProjectAvatar(result.project.id, pendingAvatarFile)
          const state = await rpc('get-state', {})
          result = { ...result, project: uploaded.project || result.project, state }
        } catch (avErr) {
          notify?.(translate('project.createdButAvatarFailed', { error: String(avErr?.message || avErr) }), 'error')
        }
      }
      onSaved?.(result)
      onClose?.()
    } catch (err) {
      const msg = String(err?.message || err)
      if (pendingAvatarFile || pendingAvatarReset) setAvatarError(msg)
      notify?.(msg, 'error')
    } finally {
      submittingRef.current = false
      setSaving(false)
    }
  }

  const onSearchKey = e => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setHighlight(h => Math.min(visibleRepos.length - 1, h + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setHighlight(h => Math.max(0, h - 1))
    } else if (e.key === 'Enter' && !e.nativeEvent?.isComposing) {
      const target = visibleRepos[highlight]
      if (target && target.nameWithOwner !== selectedRepo) {
        e.preventDefault()
        setSelectedRepo(target.nameWithOwner)
      }
    }
  }

  const renderGithubList = () => (
    <>
      <div className="ic-field">
        <div className="ic-between">
          <label className="ic-label" htmlFor="ic-gh-search">{translate('project.chooseFromRepositoriesAvailableToYour')}</label>
          <button type="button" className="ic-btn ghost sm" disabled={gh.loading} onClick={() => loadRepos({ refresh: true })} data-testid="gh-refresh">
            <RefreshCw size={13} />
            {translate('agents.refresh')}
          </button>
        </div>
        {ghFallback && (
          <div className="ic-repo-notice" data-testid="gh-fallback">
            <div>{kernelText(gh.remedy) || translate('project.cannotLoadGithubRepositories')}</div>
            <div className="ic-hint">{translate('project.loginCommand')}<code className="ic-md-inline-code">{gh.loginCommand}</code>{translate('punctuation.open')}{gh.code}{translate('project.youCanAlsoEnterARepository')}</div>
          </div>
        )}
        {/* Keep the same input so a late GitHub reply can't run autoFocus again over another field. */}
        <input
          id="ic-gh-search"
          className={ghFallback ? 'ic-input ic-mono' : 'ic-input'}
          value={ghFallback ? githubRepo : query}
          onChange={ghFallback ? e => setGithubRepo(e.target.value) : e => { setQuery(e.target.value); setSelectedRepo('') }}
          onKeyDown={ghFallback ? undefined : onSearchKey}
          placeholder={ghFallback ? translate('project.ownerRepoOrHttpsGithubCom') : translate('project.searchNameOrDescriptionToBrowse')}
          autoFocus
          autoComplete={ghFallback ? undefined : 'off'}
          data-testid={ghFallback ? 'gh-manual-input' : 'gh-search'}
        />
        {!ghFallback && (
          <>
            <div className="ic-dir-list ic-repo-list" role="listbox" aria-label={translate('project.githubRepository')}>
              {gh.loading && !visibleRepos.length ? (
                <div className="ic-empty">{translate('project.loadingGithubRepositories')}</div>
              ) : !visibleRepos.length ? (
                <div className="ic-empty">{gh.ok ? translate('project.noMatchingRepositories') : '—'}</div>
              ) : (
                visibleRepos.map((r, idx) => (
                  <button
                    type="button"
                    key={r.nameWithOwner}
                    role="option"
                    aria-selected={selectedRepo === r.nameWithOwner}
                    className={`ic-repo-row ${idx === highlight ? 'is-hl' : ''} ${selectedRepo === r.nameWithOwner ? 'is-picked' : ''}`}
                    onMouseEnter={() => setHighlight(idx)}
                    onClick={() => setSelectedRepo(r.nameWithOwner)}
                    data-testid="gh-repo-row"
                  >
                    <span className="ic-repo-name ic-mono">{r.nameWithOwner}</span>
                    {r.isPrivate && <span className="ic-badge warn"><Lock size={11} />{translate('project.private')}</span>}
                    <span className="ic-repo-desc">{r.description || translate('project.noDescription')}</span>
                    <span className="ic-hint">{fmtUpdated(r.updatedAt)}</span>
                  </button>
                ))
              )}
            </div>
            <div className="ic-between">
              <div className="ic-hint" data-testid="gh-summary">
                {gh.ok ? translate('project.matchesShowing', { total: gh.total, count: visibleRepos.length }) : ''}
                {selectedRepo ? translate('project.selected', { selectedRepo }) : ''}
              </div>
              {gh.hasMore && (
                <button type="button" className="ic-btn ghost sm" disabled={gh.loading} onClick={() => loadRepos({ append: true })}>{translate('common.loadMore')}</button>
              )}
            </div>
          </>
        )}
      </div>
      {renderCloneParent()}
    </>
  )

  const renderCloneParent = () => (
    <div className="ic-field">
      <label className="ic-label" htmlFor="ic-project-clone-dir">{translate('project.cloneIntoParentDirectory')}</label>
      <div className="ic-input-row">
        <input
          id="ic-project-clone-dir"
          className="ic-input ic-mono"
          value={cloneParentDir}
          onChange={e => setCloneParentDir(e.target.value)}
          placeholder={translate('project.leaveBlankForTheDefaultClone')}
        />
        <button type="button" className="ic-btn" onClick={() => setPickerTarget('clone')}>
          <FolderOpen size={14} />
          {translate('project.browse')}
        </button>
      </div>
    </div>
  )

  const renderPathField = (label, placeholder) => (
    <div className="ic-field">
      <label className="ic-label" htmlFor="ic-project-path">{label}</label>
      <div className="ic-input-row">
        <input
          id="ic-project-path"
          className="ic-input ic-mono"
          value={repoPath}
          onChange={e => setRepoPath(e.target.value)}
          placeholder={placeholder}
          autoFocus={!isEdit}
          data-testid="project-path-input"
        />
        <button type="button" className="ic-btn" onClick={() => setPickerTarget('repo')}>
          <FolderOpen size={14} />
          {translate('project.chooseDirectory')}
        </button>
      </div>
    </div>
  )

  const submitLabel = isEdit ? translate('project.saveChanges')
    : (sourceMode === 'github-list' && !ghFallback && !selectedRepo) ? translate('project.selectHighlightedRepository') : translate('project.confirmCreation')
  const busyLabel = sourceMode === 'github-list' || sourceMode === 'github' ? translate('project.cloning') : translate('common.saving')

  return (
    <>
      <div
        className={`ic-backdrop${closing ? ' is-closing' : ''}`}
        data-presence={closing ? 'closing' : 'open'}
        inert={closing ? true : undefined}
        {...backdrop}
      >
        <div
          ref={dialogRef}
          className={`ic-modal${closing ? ' is-closing' : ''}`}
          role="dialog"
          aria-modal="true"
          aria-label={isEdit ? translate('project.editProject') : translate('project.create')}
          data-presence={closing ? 'closing' : 'open'}
          onAnimationEnd={onAnimationEnd}
        >
          <div className="ic-modal-head">
            <div className="ic-modal-title">
              <OrbitPlusIcon size={17} />
              <span>{isEdit ? translate('project.editProjectSettings') : translate('project.create')}</span>
              {isEdit && (
                <span className={`ic-badge ${isWorkspaceEdit ? 'info' : 'accent'}`} data-testid="project-mode-badge" title={isWorkspaceEdit ? translate('project.folderWorkspaceWithoutGitWorktreesBranches') : translate('project.gitRepositoryWithIsolatedWorktreeChecks')}>
                  {isWorkspaceEdit ? translate('project.folderWorkspace') : translate('project.gitRepository')}
                </span>
              )}
            </div>
            <button type="button" className="ic-btn icon ghost" onClick={onClose} aria-label={translate('common.close')}>
              <X size={16} />
            </button>
          </div>

          <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}>
            <div className="ic-modal-body">
              {!isEdit && (
                <div className="ic-tab-group ic-project-sources" role="tablist" aria-label={translate('project.projectSource')}>
                  {SOURCES.map(s => {
                    const Icon = s.icon
                    return (
                      <button
                        key={s.id}
                        type="button"
                        role="tab"
                        aria-selected={sourceMode === s.id}
                        className={`ic-tab-btn ${sourceMode === s.id ? 'active' : ''}`}
                        onClick={() => setSourceMode(s.id)}
                        data-testid={`source-${s.id}`}
                      >
                        <Icon size={14} />
                        {s.label}
                      </button>
                    )
                  })}
                </div>
              )}

              {!isEdit && sourceMode === 'github-list' && renderGithubList()}
              {!isEdit && sourceMode === 'github' && (
                <>
                  <div className="ic-field">
                    <label className="ic-label" htmlFor="ic-project-github">{translate('project.githubUrlOrOwnerRepo')}</label>
                    <input
                      id="ic-project-github"
                      className="ic-input ic-mono"
                      value={githubRepo}
                      onChange={e => setGithubRepo(e.target.value)}
                      placeholder={translate('project.ownerRepoOrHttpsGithubCom')}
                      autoFocus
                      data-testid="gh-manual-input"
                    />
                  </div>
                  {renderCloneParent()}
                </>
              )}
              {(isEdit ? !isWorkspaceEdit : sourceMode === 'local') && renderPathField(translate('guide.localGitRepositoryPath'), '/Users/example/projects/my-repo')}
              {isWorkspace && (
                <>
                  {renderPathField(translate('project.workingFolder'), isEdit ? '' : translate('project.leaveBlankToCreateUnderData'))}
                  <div className="ic-hint" data-testid="workspace-hint">
                    {translate('project.agentsWorkDirectlyInThisFolder')}
                  </div>
                </>
              )}

              <div className="ic-grid-2">
                <div className="ic-field">
                  <label className="ic-label" htmlFor="ic-project-name">{translate('project.projectIdentifier')}</label>
                  <input
                    id="ic-project-name"
                    className="ic-input"
                    value={effectiveName}
                    onChange={e => { setNameTouched(true); setName(e.target.value) }}
                    placeholder={isWorkspace ? translate('project.eGQuarterlyReport') : translate('project.useRepositoryName')}
                    data-testid="project-name-input"
                  />
                </div>
                <div className="ic-field">
                  <label className="ic-label" htmlFor="ic-project-display-name">{translate('project.displayName')}</label>
                  <input
                    id="ic-project-display-name"
                    className="ic-input"
                    value={displayName}
                    onChange={e => setDisplayName(e.target.value)}
                    placeholder={effectiveName || translate('project.defaultsToIdentifier')}
                  />
                </div>
              </div>

              <div className="ic-grid-2">
                {!isWorkspace && (
                  <div className="ic-field">
                    <label className="ic-label" htmlFor="ic-project-branch">{translate('project.mainBranch')}</label>
                    <div className="ic-input-row">
                      <GitBranch size={14} style={{ color: 'var(--ic-text-muted)' }} />
                      <input
                        id="ic-project-branch"
                        className="ic-input ic-mono"
                        value={defaultBranch}
                        onChange={e => setDefaultBranch(e.target.value)}
                        placeholder={translate('project.leaveBlankToAutoDetect')}
                      />
                    </div>
                  </div>
                )}
                <div className="ic-field">
                  <label className="ic-label" htmlFor="ic-project-test">{translate('guide.testCommand')}</label>
                  <input
                    id="ic-project-test"
                    className="ic-input ic-mono"
                    value={testCommand}
                    onChange={e => setTestCommand(e.target.value)}
                    placeholder={isEdit ? translate('project.blankDisablesChecks') : (isWorkspace ? translate('project.optionalLeaveBlankForNoChecks') : translate('project.autoDetectIfBlankEG'))}
                  />
                </div>
                <div className="ic-field">
                  <label className="ic-label" htmlFor="ic-project-test-timeout">{translate('project.testTimeoutSecondsBlankForGlobal')}</label>
                  <NumberField id="ic-project-test-timeout" label={translate('project.testTimeoutSecondsBlankForGlobal')}
                    size="lg" min={30} max={3600} value={testTimeoutSec} onChange={setTestTimeoutSec}
                    placeholder={translate('project.default300S600ForLarge')} allowEmpty testId="project-test-timeout-input" />
                </div>
              </div>

              <div className="ic-grid-2">
                <div className="ic-field">
                  <label className="ic-label" htmlFor="ic-project-developer">{translate('project.defaultDeveloper')}</label>
                  <AgentChoice id="ic-project-developer" agents={agents} auto={translate('project.chooseByRole')}
                    value={ownerAgentId} onChange={setOwnerAgentId}
                    aria-label={translate('project.defaultDeveloper')} />
                </div>
                <div className="ic-field">
                  <label className="ic-label" htmlFor="ic-project-reviewer">{translate('project.defaultIndependentReviewer')}</label>
                  <AgentChoice id="ic-project-reviewer" agents={agents} auto={translate('project.chooseByRole')}
                    value={reviewerAgentId} onChange={setReviewerAgentId}
                    aria-label={translate('project.defaultIndependentReviewer')} />
                </div>
              </div>

              <div className="ic-field">
                <ProjectAvatarPicker
                  project={{
                    ...(project || {}),
                    name: effectiveName.trim(),
                    displayName: displayName.trim() || effectiveName.trim(),
                    accent,
                    avatarUrl: project?.avatarUrl || '',
                  }}
                  pendingFile={pendingAvatarFile}
                  pendingReset={pendingAvatarReset}
                  disabled={saving}
                  error={avatarError}
                  onSelectFile={file => {
                    setPendingAvatarFile(file)
                    setPendingAvatarReset(false)
                    setAvatarError('')
                  }}
                  onReset={() => {
                    setPendingAvatarFile(null)
                    setPendingAvatarReset(true)
                    setAvatarError('')
                  }}
                  onCancelPending={() => {
                    setPendingAvatarFile(null)
                    setPendingAvatarReset(false)
                    setAvatarError('')
                  }}
                  onError={msg => {
                    setAvatarError(msg)
                    if (msg) notify?.(msg, 'error')
                  }}
                  testIdPrefix="project-modal-avatar"
                />
              </div>

              <div className="ic-field">
                <label className="ic-label">{translate('project.accentColor')}</label>
                <div className="ic-row">
                  {PROJECT_ACCENTS.map(color => (
                    <button
                      key={color}
                      type="button"
                      onClick={() => setAccent(color)}
                      aria-label={translate('project.chooseColor', { color })}
                      className={`ic-swatch-btn ${accent === color ? 'selected' : ''}`}
                      style={{ background: color }}
                    />
                  ))}
                </div>
              </div>

              <div className="ic-field">
                <label className="ic-label" htmlFor="ic-project-description">{translate('project.projectDescription')}</label>
                <textarea
                  id="ic-project-description"
                  className="ic-textarea"
                  rows={2}
                  value={description}
                  onChange={e => setDescription(e.target.value)}
                  placeholder={isWorkspace ? translate('project.optionalFolderPurposeEGSlides') : translate('project.optionalPurposeArchitectureConstraintsOrBuild')}
                />
              </div>

              <div className="ic-project-checks">
                <Checkbox checked={autoDispatch} onChange={e => setAutoDispatch(e.target.checked)}
                  label={translate('project.allowAutomaticDispatch')} />
                <Checkbox checked={autoAnswerRoutine} onChange={e => setAutoAnswerRoutine(e.target.checked)}
                  label={translate('project.autoAnswerRoutineQuestions')} />
                {!isWorkspace && (
                  <Checkbox checked={autoReviewAfterGate} onChange={e => setAutoReviewAfterGate(e.target.checked)}
                    data-testid="project-auto-review-after-gate" label={translate('project.autoReviewAfterGate')} />
                )}
                <Checkbox checked={autoReworkOnChangesRequested} onChange={e => setAutoReworkOnChangesRequested(e.target.checked)}
                  data-testid="project-auto-rework-on-changes" label={translate('project.autoReworkOnChangesRequested')} />
                {!isWorkspace && (
                  <Checkbox checked={autoMergeAfterReview} onChange={e => setAutoMergeAfterReview(e.target.checked)}
                    label={translate('project.mergeAutomaticallyAfterApproval')} />
                )}
                <Checkbox checked={requireHumanForDeploy} onChange={e => setRequireHumanForDeploy(e.target.checked)}
                  label={translate('project.requireManualApprovalForDeployments')} />
                <Checkbox checked={requireUiConfirm} onChange={e => setRequireUiConfirm(e.target.checked)}
                  data-testid="project-require-ui-confirm" label={translate('project.requireUiConfirmation')} />
              </div>
              <div className="ic-hint" data-testid="project-require-ui-confirm-hint">
                {translate('project.requireUiConfirmationHint')}
              </div>
            </div>

            <div className="ic-modal-foot">
              <button type="button" className="ic-btn" onClick={onClose}>{translate('common.cancel')}</button>
              <BusyButton type="submit" className="primary" data-testid="project-submit"
                busy={saving} label={submitLabel} busyLabel={busyLabel} />
            </div>
          </form>
        </div>
      </div>

      <DirectoryPickerModal
        open={Boolean(pickerTarget)}
        title={pickerTarget === 'clone' ? translate('project.chooseDefaultCloneDirectory') : (isWorkspace ? translate('project.chooseWorkingFolder') : translate('project.chooseLocalGitRepository'))}
        initialPath={pickerTarget === 'clone' ? cloneParentDir : repoPath}
        requireGitRepo={pickerTarget === 'repo' && !isWorkspace}
        onSelect={selectedPath => {
          if (pickerTarget === 'clone') setCloneParentDir(selectedPath)
          else setRepoPath(selectedPath)
        }}
        onClose={() => setPickerTarget(null)}
      />
    </>
  )
}
