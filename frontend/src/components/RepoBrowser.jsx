import { t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, Copy, Eye, FileCode2, Folder, GitBranch, GitCommitHorizontal, RefreshCw, WrapText } from 'lucide-react'
import { copyText, formatShanghaiTime, rpc } from '../lib/api.js'
import { readDiffWrap, writeDiffWrap } from '../lib/diff-view.js'
import DiffLines from './DiffLines.jsx'
import { NoDiffIllustration, NoDocumentsIllustration, NoProjectsIllustration } from './BrandIllustrations.jsx'
import RichContent, { MediaImage } from './RichContent.jsx'
import { fileDirname } from '../../../src/shared/local-file-kinds.mjs'

const REPO_IMAGE_RE = /\.(?:png|jpe?g|webp|gif|svg)$/i
const REPO_MD_RE = /\.(?:md|markdown)$/i

function TreeNodes({ nodes = [], selectedPath, onSelectFile, depth = 0 }) {
  const [openMap, setOpenMap] = useState({})
  return nodes.map(node => {
    const isOpen = openMap[node.path] !== false
    if (node.type === 'dir') {
      return (
        <div key={node.path}>
          <button
            type="button"
            className="ic-nav-item"
            style={{ paddingLeft: `${8 + depth * 14}px`, paddingTop: 5, paddingBottom: 5 }}
            onClick={() => setOpenMap(m => ({ ...m, [node.path]: !isOpen }))}
          >
            <span className="ic-nav-item-left">
              {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <Folder size={13} style={{ color: 'var(--ic-accent)' }} />
              <span className="ic-nav-item-label">{node.name}</span>
            </span>
          </button>
          {isOpen && Array.isArray(node.children) && node.children.length > 0 && (
            <TreeNodes nodes={node.children} selectedPath={selectedPath} onSelectFile={onSelectFile} depth={depth + 1} />
          )}
        </div>
      )
    }
    return (
      <button
        key={node.path}
        type="button"
        className={`ic-nav-item ${selectedPath === node.path ? 'active' : ''}`}
        style={{ paddingLeft: `${24 + depth * 14}px`, paddingTop: 5, paddingBottom: 5 }}
        onClick={() => onSelectFile(node.path)}
      >
        <span className="ic-nav-item-left">
          <FileCode2 size={13} />
          <span className="ic-nav-item-label ic-mono" style={{ fontSize: '12px' }}>{node.name}</span>
        </span>
      </button>
    )
  })
}

export default function RepoBrowser({ project, notify }) {
  const [subTab, setSubTab] = useState('files')
  const [repoInfo, setRepoInfo] = useState(null)
  const [branches, setBranches] = useState([])
  const [selectedBranch, setSelectedBranch] = useState('')
  const [tree, setTree] = useState([])
  const [selectedFile, setSelectedFile] = useState(null)
  const [renderMarkdown, setRenderMarkdown] = useState(true)
  const [commits, setCommits] = useState([])
  const [commitDiff, setCommitDiff] = useState(null)
  const [diffWrap, setDiffWrap] = useState(() => readDiffWrap())
  const [loading, setLoading] = useState(false)

  const loadRepo = useCallback(async () => {
    if (!project?.id || !project?.repoPath) {
      setRepoInfo(null)
      setTree([])
      setBranches([])
      setCommits([])
      return
    }
    setLoading(true)
    try {
      const [info, br, tr, cm] = await Promise.all([
        rpc('inspect-repo', { projectId: project.id }),
        rpc('project-branches', { projectId: project.id }),
        rpc('project-tree', { projectId: project.id, depth: 3 }),
        rpc('project-commits', { projectId: project.id, limit: 25 }),
      ])
      setRepoInfo(info)
      setBranches(br.branches || [])
      setSelectedBranch(br.branches?.find(b => b.current)?.name || project.defaultBranch || '')
      setTree(tr.entries || [])
      setCommits(cm.commits || [])
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setLoading(false)
    }
  }, [project?.id, project?.repoPath, project?.defaultBranch, notify])

  useEffect(() => {
    setSelectedFile(null)
    setCommitDiff(null)
    loadRepo()
  }, [loadRepo])

  const openFile = async relPath => {
    try {
      const file = await rpc('project-file', { projectId: project.id, path: relPath })
      setSelectedFile(file)
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    }
  }

  const switchBranchCommits = async branch => {
    setSelectedBranch(branch)
    try {
      const cm = await rpc('project-commits', { projectId: project.id, branch, limit: 25 })
      setCommits(cm.commits || [])
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    }
  }

  const openCommitDiff = async sha => {
    try {
      const diff = await rpc('project-commit-diff', { projectId: project.id, sha })
      setCommitDiff(diff)
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    }
  }

  if (!project?.repoPath) {
    return (
      <div className="ic-page-scroll">
        <div className="ic-dashed-card">
          <NoProjectsIllustration size={76} />
          <div className="ic-dashed-title">{translate('repo.noLocalGitRepositoryConfigured')}</div>
          <p className="ic-dashed-desc">{translate('repo.editTheProjectToLinkA')}</p>
        </div>
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div className="ic-subtabs">
        <div className="ic-row">
          <div className="ic-tab-group">
            <button type="button" className={`ic-tab-btn ${subTab === 'files' ? 'active' : ''}`} onClick={() => setSubTab('files')}>
              {translate('repo.filesReadOnlyHead')}
            </button>
            <button type="button" className={`ic-tab-btn ${subTab === 'commits' ? 'active' : ''}`} onClick={() => setSubTab('commits')}>
              {translate('repo.history')}{commits.length})
            </button>
          </div>
          {repoInfo?.isGitRepo && (
            <span className="ic-badge ic-mono">
              <GitBranch size={12} />
              {repoInfo.currentBranch || repoInfo.defaultBranch}
            </span>
          )}
        </div>
        <div className="ic-row">
          {subTab === 'commits' && branches.length > 0 && (
            <select className="ic-select" style={{ width: 'auto', padding: '5px 8px' }} value={selectedBranch} onChange={e => switchBranchCommits(e.target.value)}>
              {branches.map(b => (
                <option key={b.name} value={b.name}>{b.name}{b.current ? ' *' : ''}</option>
              ))}
            </select>
          )}
          <button type="button" className="ic-btn sm" onClick={loadRepo} disabled={loading}>
            <RefreshCw size={13} />
            {translate('agents.refresh')}
          </button>
        </div>
      </div>

      {subTab === 'files' ? (
        <div className="ic-repo-layout">
          <div className="ic-repo-tree">
            {loading && tree.length === 0 ? (
              <div className="ic-hint" style={{ padding: '12px' }}>{translate('repo.loadingTree')}</div>
            ) : tree.length === 0 ? (
              <div className="ic-hint" style={{ padding: '12px' }}>{translate('repo.emptyDirectory')}</div>
            ) : (
              <TreeNodes nodes={tree} selectedPath={selectedFile?.path || ''} onSelectFile={openFile} />
            )}
          </div>
          <div className="ic-repo-viewer">
            {!selectedFile ? (
              <div className="ic-empty">
                <NoDocumentsIllustration size={56} />
                <div>{translate('repo.chooseATrackedFileToView')}</div>
              </div>
            ) : (
              <>
                <div className="ic-between">
                  <span className="ic-mono" style={{ fontWeight: 600 }}>{selectedFile.path}</span>
                  <div className="ic-row">
                    <span className="ic-hint">
                      {selectedFile.size} bytes{selectedFile.truncated ? translate('repo.truncated') : ''}
                    </span>
                    {!selectedFile.isBinary && REPO_MD_RE.test(selectedFile.path || '') && (
                      <button
                        type="button"
                        className={`ic-btn sm ${renderMarkdown ? 'primary' : ''}`}
                        onClick={() => setRenderMarkdown(v => !v)}
                      >
                        <Eye size={12} />
                        {renderMarkdown ? translate('repo.viewSource') : translate('repo.markdownPreview')}
                      </button>
                    )}
                    {!selectedFile.isBinary && selectedFile.content && (
                      <button
                        type="button"
                        className="ic-btn sm"
                        onClick={async () => {
                          const ok = await copyText(selectedFile.content)
                          if (ok) notify?.(translate('repo.copied', { path: selectedFile.path }), 'success')
                          else notify?.(translate('repo.couldNotCopy', { path: selectedFile.path }), 'error')
                        }}
                      >
                        <Copy size={12} />
                        {translate('repo.copyCode')}
                      </button>
                    )}
                  </div>
                </div>
                {REPO_IMAGE_RE.test(selectedFile.path || '') ? (
                  <MediaImage
                    src={`/api/repo-asset?projectId=${encodeURIComponent(project.id)}&path=${encodeURIComponent(selectedFile.path)}`}
                    alt={selectedFile.path}
                    projectId={project.id}
                    notify={notify}
                  />
                ) : selectedFile.isBinary ? (
                  <div className="ic-empty">
                    <NoDocumentsIllustration size={56} />
                    <div>{translate('repo.binaryFileTextPreviewUnavailable')}</div>
                  </div>
                ) : (REPO_MD_RE.test(selectedFile.path || '') && renderMarkdown) ? (
                  <RichContent content={selectedFile.content} projectId={project.id} repoBaseDir={fileDirname(selectedFile.path || '')} notify={notify} />
                ) : (
                  <pre className="ic-code-pre">{selectedFile.content}</pre>
                )}
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="ic-repo-layout">
          <div className="ic-repo-tree">
            {commits.map(c => (
              <button
                key={c.sha}
                type="button"
                className={`ic-nav-item ${commitDiff?.sha === c.sha ? 'active' : ''}`}
                style={{ flexDirection: 'column', alignItems: 'flex-start', gap: '3px' }}
                onClick={() => openCommitDiff(c.sha)}
              >
                <div className="ic-row" style={{ width: '100%', justifyContent: 'space-between' }}>
                  <span className="ic-mono" style={{ fontSize: '12px', color: 'var(--ic-accent)' }}>
                    <GitCommitHorizontal size={12} style={{ verticalAlign: 'middle' }} /> {c.shortSha}
                  </span>
                  <span className="ic-hint">{formatShanghaiTime(c.timestamp)}</span>
                </div>
                <div style={{ fontSize: '12px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', width: '100%' }}>
                  {c.subject}
                </div>
              </button>
            ))}
          </div>
          <div className="ic-repo-viewer">
            {!commitDiff ? (
              <div className="ic-empty">
                <NoDiffIllustration size={56} />
                <div>{translate('repo.selectACommitToViewChanges')}</div>
              </div>
            ) : (
              <>
                <pre className="ic-code-pre" style={{ maxHeight: '160px' }}>{commitDiff.summary}</pre>
                {commitDiff.diffs?.some(f => f.hunk) && (
                  <button
                    type="button"
                    className={`ic-btn sm ghost ic-diff-wrap-toggle${diffWrap ? ' is-on' : ''}`}
                    aria-pressed={diffWrap}
                    title={translate('repo.diffWrapHint')}
                    onClick={() => setDiffWrap(prev => writeDiffWrap(!prev))}
                    data-testid="repo-diff-wrap"
                  >
                    <WrapText size={13} />
                    {translate('repo.diffWrapLines')}
                  </button>
                )}
                {(commitDiff.diffs || []).map((f, idx) => (
                  <div key={`${f.path}-${idx}`} className="ic-diff-file">
                    <div className="ic-diff-file-head">
                      <span className="ic-diff-file-path" title={f.path}>{f.path}</span>
                      <span className="ic-diff-file-stats">
                        <span style={{ color: 'var(--ic-success)' }}>+{f.additions}</span>
                        <span style={{ color: 'var(--ic-danger)' }}>-{f.deletions}</span>
                        {f.hunk && (
                          <button
                            type="button"
                            className="ic-btn sm ghost"
                            title={translate('repo.copyFileDiff')}
                            onClick={async () => {
                              const ok = await copyText(f.hunk)
                              if (ok) notify?.(translate('repo.copiedDiffFor', { path: f.path }), 'success')
                              else notify?.(translate('repo.couldNotCopyDiffFor', { path: f.path }), 'error')
                            }}
                          >
                            <Copy size={12} />
                          </button>
                        )}
                      </span>
                    </div>
                    <DiffLines hunk={f.hunk} wrap={diffWrap} />
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
