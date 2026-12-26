// Cold/full prompt preview only. Keep rendered strings, paths and lookup arguments out of the result.
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { resolveMemoryHomeBudget } from '../shared/memory-budget.mjs'
import { documentInReadScope, resolveDocumentIndexBudget } from './document-index.mjs'
import { knowledgeReadScopes, memoryInScope } from './knowledge-scope.mjs'
import { memoryTaskContext } from './memory-fts.mjs'
import { ensureAdhocWorkspace } from './project-setup.mjs'
import { buildResourceHygieneReminder, buildResourceHygieneRules, compactFollowUpHygieneEnabled } from './prompts.mjs'
import {
  formatSkillIndex, listWorktreeSkills, SKILL_INDEX_MAX_CHARS, TEAM_SKILL_LIST_MAX, unshadowedGlobalSkills,
} from './skill-ledger.mjs'
import {
  createSkillLibrary, formatGlobalSkillIndex, GLOBAL_SKILL_INDEX_MAX_CHARS, GLOBAL_SKILL_LIST_MAX,
} from './skill-library.mjs'

const missing = 'not_visible_or_missing'
const usage = text => ({ chars: text.length, utf8Bytes: Buffer.byteLength(text, 'utf8') })

// All four selectors consume a prefix. Observe each accepted line where the selector actually
// renders it (including its leading newline), never infer clipping by inspecting prompt text.
function measure({ target, budget, stop, render, excluded }) {
  const query = typeof target === 'string' ? target.trim() : ''
  const truncations = {}
  let selected = 0
  let truncated = 0
  let lineChars = 0
  let lineBytes = 0
  let item
  function onEntry(id, line, clips) {
    selected++
    const size = usage(line)
    lineChars += size.chars
    lineBytes += size.utf8Bytes
    if (clips.length) truncated++
    for (const reason of clips) truncations[reason] = (truncations[reason] || 0) + 1
    if (query === id) item = { rank: selected, reason: clips.length ? 'truncated' : 'selected', truncations: clips, ...size }
  }
  const { text = '', stats, ids, previewId } = stop ? {} : render(onEntry)
  const omittedIds = stats?.omittedIds ?? ids?.slice(selected) ?? []
  const candidates = selected + omittedIds.length
  const limits = stats?.budget ?? budget
  const stopReason = stop || (!candidates ? 'no_candidates' : !omittedIds.length ? 'all_selected'
    : selected === limits.maxItems ? 'max_items' : 'max_chars')
  const size = usage(text)
  const result = {
    candidates, selected, omitted: omittedIds.length, truncated, truncations, ...size,
    overhead: { chars: size.chars - lineChars, utf8Bytes: size.utf8Bytes - lineBytes },
    budget: limits, stopReason,
  }
  if (previewId) result.projectConventionPreview = true
  // #298: why the memory candidates are in this order, and which part of it a ranked target fell into.
  const parts = stats?.ordering && { conventions: stats.conventions, guardrails: stats.guardrails, taskMatched: stats.taskMatched }
  if (parts) result.ordering = { mode: stats.ordering, ...parts, taskSelected: stats.taskInjected, taskWithheld: stats.taskWithheld }
  if (query) {
    const index = omittedIds.indexOf(query)
    result.target = item || (index >= 0
      ? { rank: selected + index + 1, reason: stopReason }
      : { reason: excluded?.(query) || missing })
    if (previewId === query) result.target.preview = true
    // Only when relevance actually reordered the candidates. Otherwise the target keeps its #290 shape.
    const { rank } = result.target
    if (rank && stats?.ordering === 'task') {
      const fixed = parts.conventions + parts.guardrails
      result.target.placement = rank <= parts.conventions ? 'convention' : rank <= fixed ? 'guardrail'
        : rank <= fixed + parts.taskMatched ? 'task' : 'recency'
    }
  }
  return result
}

function workerSkills(card, project) {
  if (!project) return []
  try {
    const dir = project.systemKey === 'adhoc'
      ? ensureAdhocWorkspace(project.repoPath, card.number, { create: false })
      : card.worktreePath || project.repoPath
    // listWorktreeSkills checks skills/, its children and SKILL.md. Check the parent as well.
    if (!dir || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return []
    if (!lstatSync(join(dir, '.agents'), { throwIfNoEntry: false })?.isDirectory()) return []
    return listWorktreeSkills(dir, { includeClipping: true }).skills
  } catch {
    return []
  }
}

function skillSections(core, card, input, stop) {
  const skills = stop ? [] : workerSkills(card, core.db.getProject(card.projectId))
  // collectSelfServeContext and the workbench's skill list ingest the inbox. A preview must never do that.
  const approved = stop ? [] : createSkillLibrary({ dataDir: core.dataDir })
    .listGlobalSkills({ status: 'approved', includeClipping: true })
  const globals = unshadowedGlobalSkills(skills, approved)
  return {
    worktreeSkills: measure({
      target: input.worktreeSkillDir, stop,
      budget: { maxChars: SKILL_INDEX_MAX_CHARS, maxItems: null, scanLimit: TEAM_SKILL_LIST_MAX },
      render: observe => ({
        text: formatSkillIndex(skills, SKILL_INDEX_MAX_CHARS, observe), ids: skills.map(s => s.dir),
      }),
    }),
    globalSkills: measure({
      target: input.globalSkillName, stop,
      budget: { maxChars: GLOBAL_SKILL_INDEX_MAX_CHARS, maxItems: null, scanLimit: GLOBAL_SKILL_LIST_MAX },
      render: observe => ({
        text: formatGlobalSkillIndex(globals, GLOBAL_SKILL_INDEX_MAX_CHARS, observe), ids: globals.map(s => s.name),
      }),
      excluded: name => approved.some(s => s.name === name) ? 'shadowed' : missing,
    }),
  }
}

// #427 The section itself is what a first turn or a new session gets, `reminder` what a rework in a continued one gets.
function hygieneSection(core, card, review, stop) {
  const scope = stop ? null : { todo: card, workspace: core.db.getProject(card.projectId)?.mode === 'workspace' }
  const section = measure({
    stop, budget: { maxChars: null, maxItems: null },
    render: observe => {
      const text = buildResourceHygieneRules({ ...scope, role: review ? 'review' : 'worker' })
      observe('rules', text, [])
      return { text }
    },
  })
  if (stop || review) return section
  return { ...section, reminder: usage(buildResourceHygieneReminder(scope)), compactFollowUp: compactFollowUpHygieneEnabled() }
}

export function injectionDiagnostics(core, sessionId, input, pickChief) {
  const { db } = core
  const sid = typeof sessionId === 'string' ? sessionId : ''
  const { card, topic, retired, review, chief, role, memoryReadScope, documentReadScope } = knowledgeReadScopes(core, sid)
  const executor = documentReadScope?.role === 'executor'
  const bound = card || topic || (executor && documentReadScope.topicId) || role === 'custom'
  const stop = !sid.trim() || retired || !bound ? 'no_scope' : ''
  const settings = stop ? null : db.getSettings()
  let { projectId = '', agentId = '' } = memoryReadScope || {}
  if (!stop && chief) {
    projectId = db.getProject(topic.projectId)?.id || ''
    agentId = pickChief(topic.chiefAgentId || settings.chiefAgentId)?.id || ''
  }
  if (executor) projectId = ''
  const topicId = topic?.id || documentReadScope?.topicId || ''
  const scope = { projectId, agentId, topicId, todoId: card?.id || '', chief, executor }
  const adhocProjectId = stop ? '' : db.getAdhocProject()?.id
  const canRead = doc => documentInReadScope(doc, documentReadScope, { adhocProjectId })

  return {
    memory: measure({
      target: input.memoryId, budget: resolveMemoryHomeBudget(null, process.env),
      stop: stop || (!settings.memoryEnabled && 'disabled'),
      // SQL selects only approved, unarchived global/project/agent rows. Preview the same cold-start
      // project convention in memory, without invoking saveMemory or touching knownMemory.
      // The same task context as the real turn: the card's title and specification, else the topic title.
      render: onEntry => db.selectMemoryHome({
        projectId, agentId, chief, preview: true, seed: false, onEntry,
        task: memoryTaskContext({ todo: card, topic: topic || (executor && db.getTopic(topicId)) || null }),
      }),
      excluded: id => {
        if (stop) return missing
        const mem = db.getMemory(id)
        if (!mem || (memoryReadScope && !memoryInScope(mem, memoryReadScope))) return missing
        if (!memoryInScope(mem, scope)) return 'outside_injection_scope'
        if (!settings.memoryEnabled) return 'disabled'
        if (mem.archivedAt) return 'archived'
        return 'not_approved'
      },
    }),
    documents: measure({
      target: input.documentId, budget: resolveDocumentIndexBudget(null, process.env),
      stop: stop || (documentReadScope?.role === 'none' && 'no_scope'),
      render: onEntry => db.selectDocumentIndex({ ...scope, canRead, onEntry }),
      excluded: id => !stop && canRead(db.getDocument(id)) ? 'outside_injection_scope' : missing,
    }),
    ...skillSections(core, card, input, stop || ((!card || review) && 'not_applicable')),
    resourceHygiene: hygieneSection(core, card, review, stop || (!card && 'not_applicable')),
  }
}
