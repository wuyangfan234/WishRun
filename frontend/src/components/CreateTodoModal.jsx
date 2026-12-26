import { t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useRef, useState } from 'react'
import { ListChecks, Trash2, X } from 'lucide-react'
import { OrbitPlusIcon } from './Icons.jsx'
import { rpc } from '../lib/api.js'
import { imeGuardProps } from '../lib/ime.js'
import { usePresence } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import useDialogFocus from './useDialogFocus.js'

export default function CreateTodoModal({
  open,
  projects = [],
  agents = [],
  defaultProjectId = '',
  defaultTopicId = '',
  onCreated,
  onClose,
  notify,
}) {
  const [projectId, setProjectId] = useState('')
  const [title, setTitle] = useState('')
  const [spec, setSpec] = useState('')
  const [kind, setKind] = useState('code')
  const [withPlan, setWithPlan] = useState(false)
  const [agentId, setAgentId] = useState('')
  const [reviewerAgentId, setReviewerAgentId] = useState('')
  const [tagsText, setTagsText] = useState('')
  const [acceptance, setAcceptance] = useState([''])
  const [saving, setSaving] = useState(false)
  const wasOpenRef = useRef(false)
  const backdropArmedAtRef = useRef(0)
  const { mounted, closing, onAnimationEnd } = usePresence(open, 150, 'ic-modal-exit')
  // Focus moves into the dialog on open, Tab stays inside, Esc closes (same unsaved-content guard as the backdrop)
  // and focus returns to the trigger on close.
  const dialogRef = useRef(null)
  const escapeRef = useRef(null)
  useDialogFocus(dialogRef, { open, onEscape: () => escapeRef.current?.() })
  useBackLayer(open, LAYER.dialog, () => escapeRef.current?.())

  // Reset form strictly on `open: false -> true` transition; SSE updates to projects/agents while open
  // must NEVER wipe user input.
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      backdropArmedAtRef.current = 0
      return
    }
    if (wasOpenRef.current) return
    wasOpenRef.current = true
    backdropArmedAtRef.current = 0
    const pid = defaultProjectId || projects[0]?.id || ''
    setProjectId(pid)
    setTitle('')
    setSpec('')
    setKind('code')
    setWithPlan(false)
    const proj = projects.find(p => p.id === pid)
    setAgentId(proj?.ownerAgentId || agents.find(a => a.role === 'builder')?.id || '')
    setReviewerAgentId(proj?.reviewerAgentId || agents.find(a => a.role === 'reviewer')?.id || '')
    setTagsText('')
    setAcceptance([''])
  }, [open, defaultProjectId, projects, agents])

  if (!mounted) return null

  const isDirty = Boolean(title.trim() || spec.trim() || tagsText.trim() || acceptance.some(s => s.trim()))
  const handleBackdropClose = () => {
    if (!isDirty) { onClose?.(); return }
    const now = Date.now()
    if (now - backdropArmedAtRef.current < 4000) {
      backdropArmedAtRef.current = 0
      onClose?.()
      return
    }
    backdropArmedAtRef.current = now
    notify?.(translate('newCard.unsavedCardClickOutsideAgainOr'), 'info')
  }
  // Esc: a clean form closes at once; unsaved content needs a second Esc within 4 s.
  escapeRef.current = () => {
    if (saving) return
    if (!isDirty) { onClose?.(); return }
    const now = Date.now()
    if (now - backdropArmedAtRef.current < 4000) {
      backdropArmedAtRef.current = 0
      onClose?.()
      return
    }
    backdropArmedAtRef.current = now
    notify?.(translate('newCard.unsavedCardPressEscAgain'), 'info')
  }

  const updateCriterion = (idx, value) => {
    setAcceptance(prev => prev.map((item, i) => (i === idx ? value : item)))
  }

  const removeCriterion = idx => {
    setAcceptance(prev => (prev.length <= 1 ? [''] : prev.filter((_, i) => i !== idx)))
  }

  const handleSubmit = async e => {
    e.preventDefault()
    if (!projectId) {
      notify?.(translate('newCard.createAndSelectAProjectFirst'), 'error')
      return
    }
    if (!title.trim()) {
      notify?.(translate('newCard.enterATaskTitle'), 'error')
      return
    }
    setSaving(true)
    try {
      const cleanedAcceptance = acceptance.map(s => s.trim()).filter(Boolean)
      const tags = tagsText.split(/[,，]/).map(s => s.trim()).filter(Boolean)
      const res = await rpc('create-todo', {
        projectId,
        topicId: defaultTopicId || '',
        title: title.trim(),
        spec: spec.trim(),
        kind,
        withPlan,
        agentId,
        reviewerAgentId,
        acceptance: cleanedAcceptance,
        tags,
      })
      notify?.(translate('newCard.createdCard', { number: res.todo?.number || '', title: res.todo?.title || '' }), 'success')
      onCreated?.(res)
      onClose?.()
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className={`ic-backdrop${closing ? ' is-closing' : ''}`}
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      onClick={handleBackdropClose}
    >
      <div
        ref={dialogRef}
        className={`ic-modal wide${closing ? ' is-closing' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={translate('board.newCard')}
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
        onClick={e => e.stopPropagation()}
      >
        <div className="ic-modal-head">
          <div className="ic-modal-title">
            <OrbitPlusIcon size={17} />
            <span>{translate('board.newCard')}</span>
          </div>
          <button type="button" className="ic-btn icon ghost" onClick={onClose} aria-label={translate('common.close')}>
            <X size={16} />
          </button>
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}>
          <div className="ic-modal-body">
            <div className="ic-grid-2">
              <div className="ic-field">
                <label className="ic-label">{translate('common.projectOwner')}</label>
                <select className="ic-select" value={projectId} onChange={e => setProjectId(e.target.value)} required>
                  {projects.length === 0 && <option value="">{translate('newCard.noProjects')}</option>}
                  {projects.map(p => (
                    <option key={p.id} value={p.id}>{p.displayName || p.name}</option>
                  ))}
                </select>
              </div>
              <div className="ic-field">
                <label className="ic-label">{translate('newCard.taskType')}</label>
                <select className="ic-select" value={kind} onChange={e => setKind(e.target.value)}>
                  <option value="code">{translate('newCard.codeIsolatedWorktreeChecksAndIndependent')}</option>
                  <option value="question">{translate('newCard.researchQATextValidationNo')}</option>
                  <option value="content">{translate('newCard.writingDocumentationTextValidationNoWorktree')}</option>
                  <option value="deploy">{translate('newCard.deploymentReleaseManualApprovalByDefault')}</option>
                </select>
              </div>
            </div>

            <div className="ic-field">
              <label className="ic-label">{translate('newCard.taskTitle')}</label>
              <input
                className="ic-input"
                value={title}
                onChange={e => setTitle(e.target.value)}
                placeholder={translate('newCard.eGBuildAFolderPicker')}
                required
                {...imeGuardProps()}
              />
            </div>

            <div className="ic-field">
              <label className="ic-label">{translate('newCard.specification')}</label>
              <textarea
                className="ic-textarea"
                rows={4}
                value={spec}
                onChange={e => setSpec(e.target.value)}
                placeholder={translate('newCard.describeTheGoalConstraintsDeliverablesAnd')}
                {...imeGuardProps()}
              />
            </div>

            <div className="ic-grid-2">
              <div className="ic-field">
                <label className="ic-label">{translate('newCard.assignedAgent')}</label>
                <select className="ic-select" value={agentId} onChange={e => setAgentId(e.target.value)}>
                  <option value="">{translate('newCard.matchByProjectOrRole')}</option>
                  {agents.map(a => (
                    <option key={a.id} value={a.id}>{a.name} ({a.harness})</option>
                  ))}
                </select>
              </div>
              <div className="ic-field">
                <label className="ic-label">{translate('agents.independentReviewer')}</label>
                <select className="ic-select" value={reviewerAgentId} onChange={e => setReviewerAgentId(e.target.value)}>
                  <option value="">{translate('newCard.matchByProjectOrRole')}</option>
                  {agents.map(a => (
                    <option key={a.id} value={a.id}>{a.name} ({a.harness})</option>
                  ))}
                </select>
              </div>
            </div>

            <div className="ic-grid-2">
              <div className="ic-field">
                <label className="ic-label">{translate('newCard.tagsCommaSeparated')}</label>
                <input
                  className="ic-input"
                  value={tagsText}
                  onChange={e => setTagsText(e.target.value)}
                  placeholder="frontend, http, security"
                />
              </div>
              <div className="ic-field" style={{ justifyContent: 'flex-end' }}>
                <label className="ic-switch" style={{ paddingBottom: '8px' }}>
                  <input type="checkbox" checked={withPlan} onChange={e => setWithPlan(e.target.checked)} />
                  {translate('newCard.requireApprovalOfAnImplementationPlan')}
                </label>
              </div>
            </div>

            <div className="ic-field">
              <div className="ic-between">
                <label className="ic-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <ListChecks size={14} />
                  {translate('newCard.acceptanceCriteria')}
                </label>
                <button
                  type="button"
                  className="ic-btn sm"
                  onClick={() => setAcceptance(prev => [...prev, ''])}
                >
                  <OrbitPlusIcon size={13} />
                  {translate('newCard.addCriterion')}
                </button>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '7px' }}>
                {acceptance.map((item, idx) => (
                  <div key={idx} className="ic-input-row">
                    <span className="ic-hint ic-mono" style={{ width: '22px' }}>{idx + 1}.</span>
                    <input
                      className="ic-input"
                      value={item}
                      onChange={e => updateCriterion(idx, e.target.value)}
                      placeholder={translate('newCard.enterAVerifiableCriterion')}
                    />
                    <button
                      type="button"
                      className="ic-btn icon ghost"
                      onClick={() => removeCriterion(idx)}
                      aria-label={translate('newCard.removeCriterion')}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div className="ic-modal-foot">
            <button type="button" className="ic-btn" onClick={onClose}>{translate('common.cancel')}</button>
            <button type="submit" className="ic-btn primary" disabled={saving || projects.length === 0}>
              {saving ? translate('newCard.creating') : translate('newCard.createCard')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
