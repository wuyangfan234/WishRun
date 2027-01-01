// Read card evidence and delivery facts against the current kernel's database and worktrees.
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import { detectRasterImage, isAllowedWorktreeAssetPath, loadAttachment, loadRepoImageAsset } from '../attachments.mjs'
import {
  buildDeliverySnapshot,
  buildRepoAssetUrl,
  cardForbiddenError,
  cardNotFoundError,
  cardSchemaError,
  discoverWorktreeEvidenceImages,
  extractUiChangedPaths,
  pairBeforeAfterImages,
} from './cards.mjs'
import { documentInReadScope } from './document-index.mjs'
import { readChangedPathsBetweenCommits, readReviewBinding } from './git-engine.mjs'
import { isWorkspaceProject } from './project-setup.mjs'
import { TODO_PHASES, isTerminalPhase } from './state-machine.mjs'
import { isDeployKind } from './text-deliverable.mjs'

export function createCardViews({ db, dataDir, clock, readTodoBaseDrift, scriptsForPreview, manifestForPreview, isSqliteLockError }) {
  const CARD_EVIDENCE_ATT_RE = /\/api\/attachments\/([A-Za-z0-9_-]{4,64})/g

  function collectAttachmentIdsFromDeliverySources({ todo, documents = [], cards = [] }) {
    const ids = new Set()
    const scan = text => {
      const s = String(text || '')
      if (!s) return
      for (const m of s.matchAll(CARD_EVIDENCE_ATT_RE)) ids.add(m[1])
    }
    for (const c of cards) {
      for (const ev of Array.isArray(c?.evidence) ? c.evidence : []) {
        if (ev?.attachmentId) ids.add(ev.attachmentId)
        if (ev?.before?.attachmentId) ids.add(ev.before.attachmentId)
        if (ev?.after?.attachmentId) ids.add(ev.after.attachmentId)
      }
    }
    for (const doc of documents) scan(doc?.content)
    if (todo?.deliverable) scan(JSON.stringify(todo.deliverable))
    for (const msg of Array.isArray(todo?.buildChat) ? todo.buildChat : []) {
      if (msg?.role !== 'run') scan(msg?.text)
    }
    return [...ids]
  }

  function cardDocumentScope({ projectId = '', topicId = '', todoId = '' } = {}) {
    const pid = String(projectId || '').trim()
    const tid = String(topicId || '').trim()
    const cid = String(todoId || '').trim()
    if (cid) return { role: 'card', projectId: pid, topicId: tid, todoId: cid }
    if (tid) return { role: 'topic', projectId: pid, topicId: tid }
    if (pid) return { role: 'project', projectId: pid }
    return { role: 'none' }
  }

  function attachmentRefInCardScope(ref, target, { adhocProjectId = '' } = {}) {
    if (!ref || typeof ref !== 'object') return false
    const adhoc = String(adhocProjectId || '').trim()
    const tPid = String(target.projectId || '').trim()
    const tTid = String(target.topicId || '').trim()
    const tCid = String(target.todoId || '').trim()
    const rPid = String(ref.projectId || '').trim()
    const rTid = String(ref.topicId || '').trim()
    const rCid = String(ref.todoId || '').trim()
    if (tCid) {
      if (rCid && rCid === tCid && (!rPid || rPid === tPid)) return true
      if (adhoc && tPid === adhoc) {
        return Boolean(tTid) && !rCid && rTid === tTid && (!rPid || rPid === adhoc)
      }
      return Boolean(tPid) && rPid === tPid
    }
    if (tTid) {
      if (tPid && (!adhoc || tPid !== adhoc) && rPid === tPid) return true
      return !rPid && !rCid && rTid === tTid
    }
    if (tPid) {
      if (adhoc && tPid === adhoc) return false
      return rPid === tPid
    }
    return false
  }

  function attachmentInCardScope(attId, scope, ownerScopes, { adhocProjectId = '' } = {}) {
    const refs = ownerScopes?.get(attId) || []
    if (!refs.length) return false
    return refs.some(r => attachmentRefInCardScope(r, scope, { adhocProjectId }))
  }

  function repoImageInCardScope(ref, scope) {
    const scopePid = String(scope?.projectId || '').trim()
    const refPid = String(ref?.projectId || '').trim()
    if (!scopePid) return false
    if (refPid && refPid !== scopePid) return false
    const scopeTid = String(scope?.todoId || '').trim()
    const refTid = String(ref?.todoId || '').trim()
    if (scopeTid && refTid && refTid !== scopeTid) return false
    return true
  }

  function collectCardEvidenceAttachmentIds(evidence = []) {
    const ids = []
    for (const ev of Array.isArray(evidence) ? evidence : []) {
      if (ev?.attachmentId) ids.push(ev.attachmentId)
      if (ev?.before?.attachmentId) ids.push(ev.before.attachmentId)
      if (ev?.after?.attachmentId) ids.push(ev.after.attachmentId)
    }
    return ids
  }

  // #248: Fail-closed ownership check for declarative card evidence[] on create / revise.
  // Rejects cross-project documents, attachments, and repo_images without acting as a cross-project existence oracle.
  function assertCardEvidenceScope(evidence = [], scope = {}, { excludeCardId = '' } = {}) {
    const list = Array.isArray(evidence) ? evidence : []
    if (!list.length) return
    const adhocProjectId = db.adhocProjectId(scope.projectId)
    const docScope = cardDocumentScope(scope)
    const attIds = collectCardEvidenceAttachmentIds(list)
    const attById = attIds.length ? db.getAttachmentsByIds(attIds) : new Map()
    const existingAttIds = [...attById.keys()]
    const ownerScopes = existingAttIds.length ? db.getAttachmentOwnerScopes(existingAttIds, { excludeCardId }) : new Map()

    const checkImageSubRef = ref => {
      if (!ref || typeof ref !== 'object') return
      if (ref.kind === 'attachment') {
        const att = attById.get(ref.attachmentId)
        if (!att || !attachmentInCardScope(ref.attachmentId, scope, ownerScopes, { adhocProjectId })) {
          throw cardForbiddenError('证据附件不存在或超出当前项目/任务范围')
        }
      } else if (ref.kind === 'repo_image') {
        if (!repoImageInCardScope(ref, scope)) {
          throw cardForbiddenError('证据仓库图片超出当前项目范围')
        }
      }
    }

    for (const ev of list) {
      if (!ev || typeof ev !== 'object') continue
      if (ev.kind === 'document') {
        const doc = db.getDocument(ev.documentId)
        if (!doc || !documentInReadScope(doc, docScope, { adhocProjectId })) {
          throw cardForbiddenError('证据文档不存在或超出当前项目/任务范围')
        }
      } else if (ev.kind === 'attachment' || ev.kind === 'repo_image') {
        checkImageSubRef(ev)
      } else if (ev.kind === 'before_after') {
        if (ev.before) checkImageSubRef(ev.before)
        if (ev.after) checkImageSubRef(ev.after)
      }
    }
  }

  /**
   * #262: Universal auto-discovery of verified in-scope visual evidence for any pending-decision card
   * (`decision` / `plan` / `delivery`): discovers worktree `evidence/k<N>-*` images (when bound to a todo)
   * AND extracts verified in-scope images from documents explicitly attached in `evidence[]`.
   */
  function discoverCardAutoVisualImages({ todo = null, project = null, evidence = [], scope = {}, excludeCardId = '' } = {}) {
    const found = []
    const seen = new Set()
    const pushImg = img => {
      if (!img) return
      const key = img.kind === 'attachment'
        ? `att:${img.attachmentId}`
        : (img.kind === 'repo_image' ? `repo:${img.projectId || ''}:${img.path || ''}` : '')
      if (!key || seen.has(key)) return
      seen.add(key)
      found.push(img)
    }

    if (todo) {
      for (const img of discoverWorktreeEvidenceImages({ todo, project })) {
        pushImg(img)
      }
    }

    const docIds = [...new Set((Array.isArray(evidence) ? evidence : [])
      .filter(ev => ev?.kind === 'document' && ev.documentId)
      .map(ev => ev.documentId))]
    if (docIds.length > 0) {
      const adhocProjectId = db.adhocProjectId(scope.projectId)
      const docScope = cardDocumentScope(scope)
      const docs = docIds
        .map(id => db.getDocument(id))
        .filter(doc => doc && documentInReadScope(doc, docScope, { adhocProjectId }))
      if (docs.length > 0) {
        const refAtts = []
        const refRepos = []
        const ATT_RE = /\/api\/attachments\/([A-Za-z0-9_-]{4,64})/g
        const LEGACY_RE = /\/api\/projects\/([A-Za-z0-9_-]{2,80})\/image\?path=([^)\s"'<>]+)/g
        const ASSET_RE = /\/api\/repo-asset\?([^)\s"'<>]+)/g
        for (const doc of docs) {
          const text = String(doc.content || '')
          for (const m of text.matchAll(ATT_RE)) refAtts.push({ id: m[1], docTitle: doc.title || '' })
          for (const m of text.matchAll(LEGACY_RE)) refRepos.push({ pid: m[1], rawPath: m[2], docTitle: doc.title || '' })
          for (const m of text.matchAll(ASSET_RE)) {
            try {
              const sp = new URLSearchParams(m[1])
              const pid = String(sp.get('projectId') || '').trim()
              const rawPath = String(sp.get('path') || '').trim()
              if (pid && rawPath) refRepos.push({ pid, rawPath, docTitle: doc.title || '' })
            } catch {}
          }
        }
        if (refAtts.length > 0) {
          const uniqueIds = [...new Set(refAtts.map(x => x.id))]
          const attById = db.getAttachmentsByIds(uniqueIds)
          const imageAttIds = [...attById.values()]
            .filter(att => ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(String(att.mime || '').split(';')[0].trim().toLowerCase()))
            .map(att => att.id)
          const ownerScopes = imageAttIds.length ? db.getAttachmentOwnerScopes(imageAttIds, { excludeCardId }) : new Map()
          for (const { id, docTitle } of refAtts) {
            const att = attById.get(id)
            if (!att) continue
            const mime = String(att.mime || '').split(';')[0].trim().toLowerCase()
            if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)) continue
            if (!attachmentInCardScope(id, scope, ownerScopes, { adhocProjectId })) continue
            pushImg({
              kind: 'attachment',
              attachmentId: att.id,
              originalName: att.originalName || '',
              ...(docTitle ? { label: docTitle } : {}),
            })
          }
        }
        for (const { pid, rawPath, docTitle } of refRepos) {
          if (!scope.projectId || pid !== scope.projectId) continue
          let decoded = String(rawPath || '').trim()
          try { decoded = decodeURIComponent(decoded) } catch { continue }
          decoded = decoded.replace(/^\.\//, '')
          if (!decoded || decoded.startsWith('/') || decoded.includes('\\') || decoded.includes('..') || decoded.includes(':') || decoded.includes('\0')) continue
          if (!/\.(png|jpe?g|webp|gif)$/i.test(decoded)) continue
          const effectiveTodoId = scope.todoId && isAllowedWorktreeAssetPath(decoded) ? scope.todoId : ''
          pushImg({
            kind: 'repo_image',
            projectId: pid,
            ...(effectiveTodoId ? { todoId: effectiveTodoId } : {}),
            path: decoded,
            originalName: basename(decoded),
            ...(docTitle ? { label: docTitle } : {}),
          })
        }
      }
    }

    return found
  }

  // #300: compare the same UI diff the delivery policy sees, including its base.
  function uiDiffDigest(snap) {
    const paths = new Set(extractUiChangedPaths(snap.diffs))
    const ui = snap.diffs.filter(diff => paths.has(diff.path))
    if (!ui.length) return ''
    return createHash('sha256').update(JSON.stringify([snap.diffStat.diffBaseSha, ui])).digest('hex')
  }

  // Only images offered on this decision count. Re-read through the same scoped loaders
  // as the workbench so a missing, replaced or non-image file never grants confirmation.
  function uiEvidenceDigest(card) {
    const evidence = enrichCardForRead(card)?.evidence || []
    const pairs = [
      ...evidence.filter(e => e.kind === 'before_after' && e.before),
      ...pairBeforeAfterImages(evidence.filter(e => e.exists)),
    ]
    if (!pairs.length) return ''
    const imageDigest = ref => {
      if (!ref || ref.exists === false) return ''
      const asset = ref.kind === 'attachment'
        ? loadAttachment({ db, dataDir, id: ref.attachmentId })
        : loadRepoImageAsset({ db, projectId: card.projectId, todoId: ref.todoId, relPath: ref.path })
      const raster = detectRasterImage(asset.buffer)
      if (!raster || raster.mime !== (asset.record?.mime || asset.mime)) return ''
      return createHash('sha256').update(asset.buffer).digest('hex')
    }
    try {
      const digest = createHash('sha256')
      for (const pair of pairs) {
        const before = imageDigest(pair.before)
        const after = imageDigest(pair.after)
        if (!before || !after || before === after) return ''
        digest.update(before).update(after)
      }
      return digest.digest('hex')
    } catch (err) {
      if (isSqliteLockError(err)) throw err
      return ''
    }
  }

  function clearPendingUiConfirmation(todo) {
    if (!todo.question?.pendingUiConfirmation) return {}
    return { question: { ...todo.question, pendingUiConfirmation: undefined } }
  }

  function reusableUiConfirmation(todo, { snap, gate, readyLiveBinding, postGateDrift }) {
    const pending = todo.question?.pendingUiConfirmation
    if (!pending || pending.actor !== 'user' || pending.todoId !== todo.id || !(pending.confirmedAt > 0)
      || pending.cardId !== todo.question.cardId || pending.offerId !== todo.question.offerId
      || !pending.headSha || !pending.uiDiffDigest || !pending.evidenceDigest
      || !gate.executed || gate.exitCode !== 0 || gate.aborted || gate.timedOut
      || !readyLiveBinding?.clean || readyLiveBinding.headSha !== pending.headSha
      || gate.headSha !== pending.headSha || snap.headSha !== pending.headSha
      || (postGateDrift?.diffBaseSha && postGateDrift.diffBaseSha !== snap.diffStat.diffBaseSha)
      || uiDiffDigest(snap) !== pending.uiDiffDigest || !db.getProject(todo.projectId)?.requireUiConfirm) return null
    const card = db.getCard(pending.cardId)
    if (card?.kind !== 'decision' || card.todoId !== todo.id || card.projectId !== todo.projectId || card.offerId !== pending.offerId
      || card.status !== 'resolved' || card.resolution?.action !== 'resolve' || card.resolution.actor !== 'user'
      || card.resolution.offerId !== pending.offerId || card.resolution.optionId !== pending.optionId
      || uiEvidenceDigest(card) !== pending.evidenceDigest) return null
    return pending
  }

  /**
   * #262: Computes whether any UI source files changed between `todo.uiConfirmedSha` and `binding.headSha`.
   * Fail-closed: if git cannot diff the two commits, treats UI as potentially changed (`true`).
   */
  async function attachUiChangeSinceConfirm(todo, project, binding) {
    if (!binding || !todo?.uiConfirmedSha || !binding.headSha) return binding
    if (binding.headSha === todo.uiConfirmedSha) {
      return { ...binding, uiChangedSinceConfirm: false }
    }
    const changedPaths = await readChangedPathsBetweenCommits(
      todo.worktreePath,
      todo.uiConfirmedSha,
      binding.headSha,
      { repoPath: project?.repoPath || '' },
    ).catch(() => null)
    const uiChanged = changedPaths === null
      ? true
      : extractUiChangedPaths(changedPaths.map(p => ({ path: p }))).length > 0
    return { ...binding, uiChangedSinceConfirm: uiChanged }
  }

  function enrichCardForRead(card) {
    if (!card) return null
    const rawEv = Array.isArray(card.evidence) ? card.evidence : []
    if (!rawEv.length) return card
    const scope = { projectId: card.projectId || '', topicId: card.topicId || '', todoId: card.todoId || '' }
    const docScope = cardDocumentScope(scope)
    const adhocProjectId = db.adhocProjectId(scope.projectId)
    const attIds = collectCardEvidenceAttachmentIds(rawEv)
    const attById = attIds.length ? db.getAttachmentsByIds(attIds) : new Map()
    const existingAttIds = [...attById.keys()]
    const ownerScopes = existingAttIds.length ? db.getAttachmentOwnerScopes(existingAttIds, { excludeCardId: card.id }) : new Map()
    let cachedRepoRoots = undefined
    const resolveRepoRoots = () => {
      if (cachedRepoRoots !== undefined) return cachedRepoRoots
      const roots = []
      const todo = scope.todoId ? db.getTodo(scope.todoId) : null
      if (todo?.worktreePath && existsSync(todo.worktreePath)) {
        roots.push(todo.worktreePath)
      }
      const proj = scope.projectId ? db.getProject(scope.projectId) : null
      const repoDir = String(proj?.repoPath || '').trim()
      if (repoDir && existsSync(repoDir) && !roots.includes(repoDir)) {
        roots.push(repoDir)
      }
      cachedRepoRoots = roots
      return cachedRepoRoots
    }
    const redactedEvidencePlaceholder = kind => ({
      kind,
      exists: false,
      url: '',
    })
    const enrichImgRef = ref => {
      if (!ref || typeof ref !== 'object') return redactedEvidencePlaceholder('unknown')
      if (ref.kind === 'attachment') {
        const rawAtt = attById.get(ref.attachmentId)
        const allowed = Boolean(rawAtt) && attachmentInCardScope(ref.attachmentId, scope, ownerScopes, { adhocProjectId })
        if (!allowed) {
          return redactedEvidencePlaceholder('attachment')
        }
        return {
          kind: 'attachment',
          attachmentId: rawAtt.id,
          url: `/api/attachments/${encodeURIComponent(rawAtt.id)}`,
          exists: true,
          originalName: rawAtt.originalName || '',
          mime: rawAtt.mime || '',
          width: rawAtt.width ?? null,
          height: rawAtt.height ?? null,
          ...(ref.label ? { label: ref.label } : {}),
          ...(ref.caption ? { caption: ref.caption } : {}),
          ...(ref.role ? { role: ref.role } : {}),
        }
      }
      if (ref.kind === 'repo_image') {
        if (!repoImageInCardScope(ref, scope)) {
          return redactedEvidencePlaceholder('repo_image')
        }
        const allowWorktree = Boolean(scope.todoId && isAllowedWorktreeAssetPath(ref.path))
        const proj = scope.projectId ? db.getProject(scope.projectId) : null
        const mainRepoDir = String(proj?.repoPath || '').trim()
        const roots = allowWorktree
          ? resolveRepoRoots()
          : (mainRepoDir && existsSync(mainRepoDir) ? [mainRepoDir] : [])
        let fileExists = false
        for (const root of roots) {
          if (!root || !ref.path || !existsSync(root)) continue
          const abs = resolve(root, ref.path)
          const rel = relative(root, abs)
          if (rel && !rel.startsWith('..') && !isAbsolute(rel) && existsSync(abs)) {
            try {
              const realRoot = realpathSync(root)
              const realAbs = realpathSync(abs)
              const realRel = relative(realRoot, realAbs)
              if (realRel && !realRel.startsWith('..') && !isAbsolute(realRel)) {
                const realRelPosix = realRel.replace(/\\/g, '/')
                if (!allowWorktree || isAllowedWorktreeAssetPath(realRelPosix)) {
                  fileExists = true
                  break
                }
              }
            } catch {
              // continue checking fallback root
            }
          }
        }
        if (!fileExists) {
          return redactedEvidencePlaceholder('repo_image')
        }
        const effectiveTodoId = allowWorktree ? scope.todoId : ''
        return {
          kind: 'repo_image',
          projectId: scope.projectId,
          ...(effectiveTodoId ? { todoId: effectiveTodoId } : {}),
          path: ref.path,
          url: buildRepoAssetUrl({ projectId: scope.projectId, path: ref.path, todoId: effectiveTodoId }),
          exists: true,
          ...(ref.label ? { label: ref.label } : {}),
          ...(ref.caption ? { caption: ref.caption } : {}),
          ...(ref.role ? { role: ref.role } : {}),
        }
      }
      return redactedEvidencePlaceholder(String(ref.kind || 'unknown'))
    }
    const evidence = rawEv.map(ev => {
      if (!ev || typeof ev !== 'object') return redactedEvidencePlaceholder('unknown')
      if (ev.kind === 'attachment' || ev.kind === 'repo_image') return enrichImgRef(ev)
      if (ev.kind === 'document') {
        const rawDoc = db.getDocument(ev.documentId)
        const allowed = Boolean(rawDoc) && documentInReadScope(rawDoc, docScope, { adhocProjectId })
        if (!allowed) {
          return redactedEvidencePlaceholder('document')
        }
        return {
          kind: 'document',
          documentId: rawDoc.id,
          url: `/api/documents/${encodeURIComponent(rawDoc.id)}`,
          exists: true,
          title: rawDoc.title || '',
          docKind: rawDoc.kind || 'note',
          charCount: String(rawDoc.content || '').length,
          ...(ev.label ? { label: ev.label } : {}),
          ...(ev.caption ? { caption: ev.caption } : {}),
        }
      }
      if (ev.kind === 'before_after') {
        return {
          kind: 'before_after',
          before: ev.before ? enrichImgRef(ev.before) : null,
          after: ev.after ? enrichImgRef(ev.after) : null,
          isNew: !ev.before,
          ...(ev.label ? { label: ev.label } : {}),
          ...(ev.caption ? { caption: ev.caption } : {}),
        }
      }
      return redactedEvidencePlaceholder(String(ev.kind || 'unknown'))
    })
    return { ...card, evidence }
  }

  function buildHostDeliverySnapshotSync(todo, { extraCards = [], liveBinding = null, baseDrift = null } = {}) {
    const project = db.getProject(todo.projectId)
    const documents = db.listDocuments({ todoId: todo.id, includeContent: true })
    const storedCards = db.listCards({ todoId: todo.id, includeClosed: true, includeArchived: true, limit: 50 }).cards
    const cards = Array.isArray(extraCards) && extraCards.length > 0
      ? [...storedCards, ...extraCards.filter(Boolean)]
      : storedCards
    const attIds = collectAttachmentIdsFromDeliverySources({ todo, documents, cards })
    const rawAttachmentsById = attIds.length ? db.getAttachmentsByIds(attIds) : new Map()
    const existingAttIds = [...rawAttachmentsById.keys()]
    const ownerScopes = existingAttIds.length ? db.getAttachmentOwnerScopes(existingAttIds) : new Map()
    const adhocProjectId = db.adhocProjectId(todo.projectId)
    const todoScope = { projectId: todo.projectId || '', topicId: todo.topicId || '', todoId: todo.id }
    const attachmentsById = new Map()
    for (const [aid, att] of rawAttachmentsById.entries()) {
      if (attachmentInCardScope(aid, todoScope, ownerScopes, { adhocProjectId })) {
        attachmentsById.set(aid, att)
      }
    }
    const reviewerId = String(todo.review?.reviewerAgentId || todo.reviewerAgentId || '').trim()
    const reviewerAgent = reviewerId ? db.getAgent(reviewerId) : null
    return buildDeliverySnapshot({
      todo,
      project,
      documents,
      cards,
      attachmentsById,
      reviewerAgent,
      liveBinding,
      baseDrift,
      scripts: scriptsForPreview?.(todo, project, liveBinding, baseDrift),
      manifestRequired: manifestForPreview?.(baseDrift),
      now: clock(),
    })
  }

  async function buildHostDeliverySnapshotForTodo(todo, { extraCards = [], liveBinding = undefined, baseDrift = undefined } = {}) {
    const project = db.getProject(todo.projectId)
    let resolvedBinding = liveBinding
    if (resolvedBinding === undefined) {
      resolvedBinding = null
      // In review a missing worktree is a fact the merge guard refuses on, so it is read as unreadable, not left out.
      // Later the worktree has been cleaned up on purpose.
      if (todo.worktreePath && !isWorkspaceProject(project) && (todo.phase === 'review' || existsSync(todo.worktreePath))) {
        try {
          resolvedBinding = await readReviewBinding(todo.worktreePath, { repoPath: project?.repoPath })
          if (resolvedBinding) {
            resolvedBinding = await attachUiChangeSinceConfirm(todo, project, resolvedBinding)
          }
        } catch {
          resolvedBinding = null
        }
      }
    }
    let resolvedDrift = baseDrift
    if (resolvedDrift === undefined) {
      resolvedDrift = null
      try {
        resolvedDrift = await readTodoBaseDrift(todo, project)
      } catch {
        resolvedDrift = null
      }
    }
    return buildHostDeliverySnapshotSync(todo, { extraCards, liveBinding: resolvedBinding, baseDrift: resolvedDrift })
  }

  /**
   * Read-only host-authoritative delivery facts aggregation (#248 OPT-1 Slice 1).
   * Single-card mode (`todoId`): returns authoritative snapshot for that task card.
   * List mode (`!todoId`): returns authoritative snapshots for eligible `review` / deploy-redline /
   * unreviewed-merge (and optionally `done`) task cards matching optional `projectId` / `topicId`.
   * Ignores any caller-supplied facts/overrides.
   */
  async function getDeliverySnapshot({
    todoId = '',
    projectId = '',
    topicId = '',
    includeCompleted = false,
    limit = 50,
    accountId,
  } = {}) {
    const tid = String(todoId || '').trim()
    if (tid) {
      const todo = db.getTodo(tid)
      if (!todo) throw Object.assign(new Error(`Todo not found: ${tid}`), { status: 404 })
      const snapshot = await buildHostDeliverySnapshotForTodo(todo)
      return { ok: true, todoId: todo.id, snapshot }
    }
    const lim = Math.max(1, Math.min(100, Math.floor(Number(limit) || 50)))
    // #444 Narrow card rows choose the cards, and only the chosen ones are read whole (diffs, conversation, run log).
    const phases = TODO_PHASES.filter(p => !isTerminalPhase(p) || (includeCompleted && p === 'done'))
    const candidates = []
    let cursor = ''
    do {
      const page = db.listTodosPage({ projectId: String(projectId || ''), topicId: String(topicId || ''), phases, limit: 2000, cursor, projection: 'card', accountId })
      candidates.push(...page.todos)
      cursor = page.nextCursor
    } while (cursor)
    const eligible = candidates.filter(t => {
      if (t.phase === 'review') return true
      if (includeCompleted && t.phase === 'done') return true
      if (t.unreviewedMergeAskSha && !isTerminalPhase(t.phase)) return true
      const proj = db.getProject(t.projectId)
      if (isDeployKind(t.kind) && proj?.requireHumanForDeploy !== false && !t.deployApprovedAt && !isTerminalPhase(t.phase)) return true
      return false
    })
    // The order of listTodos; pages break ties by id. All cards are read before the first await, so as of one moment.
    const selected = eligible.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt).slice(0, lim).map(t => db.getTodo(t.id))
    const snapshots = []
    for (const todo of selected) {
      snapshots.push(await buildHostDeliverySnapshotForTodo(todo))
    }
    return { ok: true, snapshots, total: snapshots.length, capturedAt: clock() }
  }

  function listCards({
    projectId = '',
    topicId = '',
    todoId = '',
    kind = '',
    kinds = null,
    status = '',
    statuses = null,
    includeClosed = false,
    includeArchived = false,
    archivedOnly = false,
    limit = 50,
    cursor = '',
    page = undefined,
    pageSize = 50,
    order = '',
    locateCardId = '',
    accountId,
  } = {}) {
    const filter = { projectId, topicId, todoId, kind, kinds, status, statuses, includeClosed, includeArchived, archivedOnly, accountId }
    // `capturedAt` is the kernel's own clock: with it a page can tell a card that came later from one on another page.
    const capturedAt = clock()
    const found = db.listCards({ ...filter, limit, cursor, page, pageSize, order, locateCardId })
    return { ok: true, ...found, cards: found.cards.map(enrichCardForRead), counts: db.cardCounts(filter), capturedAt }
  }

  async function getCard({ cardId = '', id = '', includeObservations = false, includeLiveFacts = false } = {}) {
    const cid = String(cardId || id || '').trim()
    if (!cid) throw cardSchemaError('缺少 cardId')
    const card = db.getCard(cid)
    if (!card) throw cardNotFoundError(cid)
    const out = {
      ok: true,
      card: enrichCardForRead(card),
    }
    if (includeObservations) {
      out.observations = db.listCardObservations(card.id)
    }
    if (includeLiveFacts && card.todoId) {
      const todo = db.getTodo(card.todoId)
      if (todo) out.deliverySnapshot = await buildHostDeliverySnapshotForTodo(todo)
    }
    return out
  }

  return {
    assertCardEvidenceScope,
    discoverCardAutoVisualImages,
    uiDiffDigest,
    uiEvidenceDigest,
    clearPendingUiConfirmation,
    reusableUiConfirmation,
    attachUiChangeSinceConfirm,
    enrichCardForRead,
    buildHostDeliverySnapshotSync,
    buildHostDeliverySnapshotForTodo,
    getDeliverySnapshot,
    listCards,
    getCard,
  }
}
