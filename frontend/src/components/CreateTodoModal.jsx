import { MAX_TAG_CHARS, MAX_TAGS } from '../../../src/shared/todo-tags.mjs'
import { t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useRef, useState } from 'react'
import { ListChecks, Trash2, X } from 'lucide-react'
import { Choice, AgentChoice, projectOption } from './FormChoice.jsx'
import { SegmentedControl } from './affectui/segmented-control-clean.tsx'
import { TagInput } from './affectui/tag-input-clean.tsx'
import { Checkbox } from './affectui/checkbox-clean.tsx'
import BusyButton from './BusyButton.jsx'
import { OrbitPlusIcon } from './Icons.jsx'
import { rpc } from '../lib/api.js'
import { imeGuardProps } from '../lib/ime.js'
import { usePresence } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import useDialogFocus from './useDialogFocus.js'
import useBackdropDismiss from './useBackdropDismiss.js'
import useHoldPage from './useHoldPage.js'

export default function CreateTodoModal({
  open,
  phone = false,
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
  const [tags, setTags] = useState([])
  const [tagDraft, setTagDraft] = useState('')
  const tagField = useRef(null)
  const initialProjectId = useRef('')
  const selectedByHand = useRef({ agent: false, reviewer: false })
  const criteria = useRef(null)
  const [acceptance, setAcceptance] = useState([''])
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false) // the same within the tick of the press, before it is rendered
  const wasOpenRef = useRef(false)
  const backdropArmedAtRef = useRef(0)
  const { mounted, closing, onAnimationEnd } = usePresence(open, 150, 'ic-modal-exit')
  // Focus moves into the dialog on open, Tab stays inside, Esc closes (same unsaved-content guard as the backdrop)
  // and focus returns to the trigger on close.
  const dialogRef = useRef(null)
  const escapeRef = useRef(null)
  useDialogFocus(dialogRef, { open, onEscape: () => escapeRef.current?.(), cycleTab: true })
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
    initialProjectId.current = pid
    setProjectId(pid)
    setTitle('')
    setSpec('')
    setKind('code')
    setWithPlan(false)
    const proj = projects.find(p => p.id === pid)
    setAgentId(proj?.ownerAgentId || agents.find(a => a.role === 'builder')?.id || '')
    setReviewerAgentId(proj?.reviewerAgentId || agents.find(a => a.role === 'reviewer')?.id || '')
    selectedByHand.current = { agent: false, reviewer: false }
    setTags([])
    setTagDraft('')
    setAcceptance([''])
  }, [open, defaultProjectId, projects, agents])

  const changeProject = id => {
    const project = projects.find(p => p.id === id)
    setProjectId(id)
    if (!selectedByHand.current.agent) setAgentId(project?.ownerAgentId || agents.find(a => a.role === 'builder')?.id || '')
    if (!selectedByHand.current.reviewer) setReviewerAgentId(project?.reviewerAgentId || agents.find(a => a.role === 'reviewer')?.id || '')
  }

  const isDirty = Boolean(title.trim() || spec.trim() || tags.length || tagDraft.trim() || acceptance.some(s => s.trim())
    || withPlan || kind !== 'code' || projectId !== initialProjectId.current || selectedByHand.current.agent || selectedByHand.current.reviewer)
  // #481 Removing a criterion moves the ones below it into other fields, which the user never typed in.
  useHoldPage('new-card', open && isDirty)

  const backdrop = useBackdropDismiss(() => {
    if (savingRef.current) return
    if (!isDirty) { onClose?.(); return }
    const now = Date.now()
    if (now - backdropArmedAtRef.current < 4000) {
      backdropArmedAtRef.current = 0
      onClose?.()
      return
    }
    backdropArmedAtRef.current = now
    notify?.(translate('newCard.unsavedCardClickOutsideAgainOr'), 'info')
  })
  if (!mounted) return null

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
    notify?.(phone ? translate('newCard.unsavedBack') : translate('newCard.unsavedCardPressEscAgain'), 'info')
  }

  const types = [
    ['code', translate('newCard.codeShort'), translate('newCard.codeIsolatedWorktreeChecksAndIndependent')],
    ['question', translate('newCard.questionShort'), translate('newCard.researchQATextValidationNo')],
    ['content', translate('newCard.contentShort'), translate('newCard.writingDocumentationTextValidationNoWorktree')],
    ['deploy', translate('newCard.deployShort'), translate('newCard.deploymentReleaseManualApprovalByDefault')],
  ]

  // Ad hoc tasks reserve a tag for the system. Warn here instead of losing
  // excess or overlong tags when the kernel trims its payload.
  const tagLimit = projects.find(p => p.id === projectId)?.systemKey === 'adhoc' ? MAX_TAGS - 1 : MAX_TAGS
  const validateTag = tag => tag.length <= MAX_TAG_CHARS || translate('controls.tagLength', { max: MAX_TAG_CHARS })

  const updateCriterion = (idx, value) => {
    setAcceptance(prev => prev.map((item, i) => (i === idx ? value : item)))
  }

  const focusCriterion = idx => requestAnimationFrame(() => criteria.current?.querySelectorAll('input')[idx]?.focus())
  const removeCriterion = idx => {
    focusCriterion(Math.max(0, Math.min(idx, acceptance.length - 2)))
    setAcceptance(prev => (prev.length <= 1 ? [''] : prev.filter((_, i) => i !== idx)))
  }

  const handleSubmit = async e => {
    e.preventDefault()
    if (savingRef.current) return
    if (!projectId) {
      notify?.(translate('newCard.createAndSelectAProjectFirst'), 'error')
      return
    }
    if (!title.trim()) {
      notify?.(translate('newCard.enterATaskTitle'), 'error')
      return
    }
    // An implicit submit need not blur the tag field first.
    const pending = tagDraft.split(/[,，;；\n]+/).map(s => s.trim()).filter(Boolean)
    const allTags = [...new Set([...tags, ...pending])]
    const invalid = allTags.find(tag => validateTag(tag) !== true)
    if (invalid || allTags.length > tagLimit) {
      tagField.current?.focus()
      notify?.(invalid ? validateTag(invalid) : translate('controls.tagLimit', { max: tagLimit }), 'error')
      return
    }
    savingRef.current = true
    setSaving(true)
    try {
      const cleanedAcceptance = acceptance.map(s => s.trim()).filter(Boolean)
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
        tags: allTags,
      })
      notify?.(translate('newCard.createdCard', { number: res.todo?.number || '', title: res.todo?.title || '' }), 'success')
      onCreated?.(res)
      onClose?.()
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return (
    <div
      className={`ic-backdrop${closing ? ' is-closing' : ''}`}
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      {...backdrop}
    >
      <div
        ref={dialogRef}
        className={`ic-modal wide${closing ? ' is-closing' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={translate('board.newCard')}
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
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
          <div className="ic-modal-body ic-card-form">
            <div className="ic-grid-2">
              <div className="ic-field">
                <label className="ic-label" htmlFor="ic-card-project">{translate('common.projectOwner')}</label>
                <Choice id="ic-card-project" value={projectId} onChange={changeProject} required
                  placeholder={translate('newCard.noProjects')} aria-label={translate('common.projectOwner')}
                  options={projects.map(projectOption)} />
              </div>
              <div className="ic-field">
                <label className="ic-label" htmlFor="ic-card-kind">{translate('newCard.taskType')}</label>
                <SegmentedControl activeId="ic-card-kind" describedBy="ic-card-kind-hint" variant="tray" size="lg" fullWidth
                  value={kind} onChange={setKind} aria-label={translate('newCard.taskType')}
                  options={types.map(([value, label]) => ({ value, label }))} />
                <span id="ic-card-kind-hint" className="ic-hint" aria-live="polite">{types.find(([value]) => value === kind)[2]}</span>
              </div>
            </div>

            <div className="ic-field">
              <label className="ic-label" htmlFor="ic-card-title">{translate('newCard.taskTitle')}</label>
              <input
                id="ic-card-title"
                className="ic-input"
                value={title}
                onChange={e => setTitle(e.target.value)}
                placeholder={translate('newCard.eGBuildAFolderPicker')}
                required
                {...imeGuardProps()}
              />
            </div>

            <div className="ic-field">
              <label className="ic-label" htmlFor="ic-card-spec">{translate('newCard.specification')}</label>
              <textarea
                id="ic-card-spec"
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
                <label className="ic-label" htmlFor="ic-card-agent">{translate('newCard.assignedAgent')}</label>
                <AgentChoice id="ic-card-agent" agents={agents} auto={translate('newCard.matchByProjectOrRole')}
                  aria-label={translate('newCard.assignedAgent')} value={agentId}
                  onChange={id => { selectedByHand.current.agent = true; setAgentId(id) }} />
              </div>
              <div className="ic-field">
                <label className="ic-label" htmlFor="ic-card-reviewer">{translate('agents.independentReviewer')}</label>
                <AgentChoice id="ic-card-reviewer" agents={agents} auto={translate('newCard.matchByProjectOrRole')}
                  aria-label={translate('agents.independentReviewer')} value={reviewerAgentId}
                  onChange={id => { selectedByHand.current.reviewer = true; setReviewerAgentId(id) }} />
              </div>
            </div>

            <div className="ic-grid-2">
              <div className="ic-field">
                <label className="ic-label" htmlFor="ic-card-tags">{translate('newCard.tagsCommaSeparated')}</label>
                <TagInput id="ic-card-tags" ref={tagField} value={tags} onChange={setTags}
                  max={tagLimit} validate={validateTag} draft={tagDraft} onDraftChange={setTagDraft} />
              </div>
              <div className="ic-field ic-card-plan">
                <Checkbox checked={withPlan} onChange={e => setWithPlan(e.target.checked)}
                  label={translate('newCard.requireApprovalOfAnImplementationPlan')} />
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
                  onClick={() => { focusCriterion(acceptance.length); setAcceptance(prev => [...prev, '']) }}
                >
                  <OrbitPlusIcon size={13} />
                  {translate('newCard.addCriterion')}
                </button>
              </div>
              <div ref={criteria} style={{ display: 'flex', flexDirection: 'column', gap: '7px' }}>
                {acceptance.map((item, idx) => (
                  <div key={idx} className="ic-input-row">
                    <span className="ic-hint ic-mono" style={{ width: '22px' }}>{idx + 1}.</span>
                    <input
                      className="ic-input"
                      value={item}
                      onChange={e => updateCriterion(idx, e.target.value)}
                      placeholder={translate('newCard.enterAVerifiableCriterion')}
                      aria-label={translate('newCard.criterionNumber', { number: idx + 1 })}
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
            <BusyButton type="submit" className="primary" busy={saving} disabled={projects.length === 0} label={translate('newCard.createCard')} busyLabel={translate('newCard.creating')} />
          </div>
        </form>
      </div>
    </div>
  )
}
