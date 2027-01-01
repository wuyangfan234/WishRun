// Size budgets, truncation utilities, and input length guards for infinite-code payloads.
import { MAX_TAG_CHARS, MAX_TAGS } from '../shared/todo-tags.mjs'

export const SNAPSHOT_BUDGET = 1_500_000
export const TODO_DETAIL_BUDGET = 500_000
export const TOPIC_MESSAGES_BUDGET = 500_000
export const DIFF_JSON_BUDGET = 220_000

export const MAX_LINE_CHARS = 500
export const MAX_HUNK_CHARS = 40_000
export const MAX_TOTAL_HUNK_CHARS = 160_000

export const MAX_LAST_ERROR_CHARS = 2000
export const MAX_TIMELINE_EVENT_CHARS = 600
export const MAX_TIMELINE_ENTRIES = 80
export const MAX_PLAN_BYTES = 50_000
export const MAX_CHAT_ENTRY_CHARS = 12000
export const MAX_CHAT_ENTRIES = 24
export const MAX_RUN_LOG_ENTRIES = 240 // #55 run-log rows (role 'run') kept per card, on top of MAX_CHAT_ENTRIES
export const MAX_SPEC_CHARS = 20_000
export const MAX_TITLE_CHARS = 200
export const MAX_CHARTER_CHARS = 20_000
export const MAX_TOPIC_MESSAGE_CHARS = 20_000
export const MAX_TOPIC_MESSAGES_IN_VIEW = 40
export const MAX_QUEUED_ITEMS_IN_VIEW = 20
export { MAX_MEMORY_CONTENT_CHARS } from '../shared/memory-budget.mjs'
export const MAX_MEMORY_TITLE_CHARS = 160
export const MAX_QUESTION_TEXT_CHARS = 2000
export const MAX_BRIEF_TEXT_CHARS = 2000
export const MAX_TODO_PROGRESS_CHARS = 200
// #364 the plan a build session keeps with write_todos
export const AGENT_TODO_STATUSES = Object.freeze(['pending', 'in_progress', 'completed'])
export const MAX_AGENT_TODOS = 30
export const MAX_AGENT_TODO_CHARS = 200
export const MAX_QUEUED_TEXT_CHARS = 12_000
export const MAX_OPTION_ID_CHARS = 120
export const MAX_CLONE_ROOT_CHARS = 1000
export { MAX_TAG_CHARS, MAX_TAGS }
export const MAX_TOPIC_TITLE_CHARS = 160
export const MAX_AGENT_REF_CHARS = 120
export const MAX_RUN_AT_CHARS = 80
export const MAX_SYSTEM_PROMPT_CHARS = 20_000
export const MAX_DELIVERABLE_TEXT_CHARS = 16_000
export const MAX_DOCUMENT_CONTENT_CHARS = 200_000

export const MODEL_CONFIG_LIMITS = Object.freeze({
  id: 120,
  label: 80,
  harness: 80,
  authMode: 40,
  profile: 120,
  provider: 160,
  model: 240,
  effort: 40,
  sandbox: 60,
  baseUrl: 500,
})

export const PROJECT_TEXT_LIMITS = Object.freeze({
  name: 120,
  displayName: 120,
  repoPath: 1000,
  githubRepo: 200,
  remoteUrl: 500,
  defaultBranch: 120,
  testCommand: 500,
  description: 2000,
})

export const PROJECT_DESCRIPTIVE_FIELDS = Object.freeze(['name', 'displayName', 'description'])

export const BRIEF_SOFT_LIMITS = Object.freeze({
  goal: 200,
  progress: 400,
  next: 100,
  waitingOnYou: MAX_BRIEF_TEXT_CHARS,
  waitingTitle: MAX_BRIEF_TEXT_CHARS,
  waitingRecommendation: MAX_BRIEF_TEXT_CHARS,
  blocked: MAX_BRIEF_TEXT_CHARS,
})

const GENERATED_PATH = /(^|\/)(dist|build|out|vendor|node_modules)\/|\.min\.(js|css)$|\.map$|(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|uv\.lock|poetry\.lock|Cargo\.lock)$/i
const QUESTION_TEXT_KEYS = ['title', 'why', 'recommendation', 'answeredText']
const BRIEF_TEXT_KEYS = ['goal', 'progress', 'next', 'waitingOnYou', 'waitingTitle', 'waitingRecommendation', 'blocked']

export function byteLen(value) {
  return Buffer.byteLength(JSON.stringify(value ?? null), 'utf8')
}

export function clampText(value, maxChars) {
  // A string that already fits is returned as is. A limit that is not a finite number still yields '' below.
  if (typeof value === 'string' && Number.isFinite(maxChars) && value.length <= maxChars) return value
  const text = String(value ?? '')
  if (!Number.isFinite(maxChars) || maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars === 1) return '…'
  let head = text.slice(0, maxChars - 1)
  const last = head.charCodeAt(head.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1)
  return `${head}…`
}

export function clampUtf8(value, maxBytes) {
  const text = String(value ?? '')
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const ellipsis = '…'
  const ellipsisBytes = Buffer.byteLength(ellipsis, 'utf8')
  if (maxBytes <= ellipsisBytes) return ''
  const target = maxBytes - ellipsisBytes
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= target) lo = mid
    else hi = mid - 1
  }
  let head = text.slice(0, lo)
  if (head.length > 0) {
    const last = head.charCodeAt(head.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1)
  }
  return `${head}${ellipsis}`
}

export function assertMaxLength(field, value, maxChars) {
  const text = String(value ?? '')
  if (text.length > maxChars) {
    const err = new Error(`${field} 超过 ${maxChars} 字符上限（当前 ${text.length} 字符），未保存`)
    err.status = 400
    throw err
  }
  return text
}

export function echoesShortenedView(stored, incoming, maxChars) {
  const full = String(stored ?? '')
  return full.length > maxChars && String(incoming ?? '') === clampText(full, maxChars)
}

export function isGeneratedDiff(path, hunk) {
  if (GENERATED_PATH.test(String(path || ''))) return true
  return String(hunk || '').split('\n').some(line => line.length > 4000)
}

export function clampDiffEntry(entry, remaining = MAX_HUNK_CHARS, maxLines = 400) {
  if (!entry || typeof entry !== 'object') return entry
  const filePath = String(entry.path || '')
  const hunk = String(entry.hunk || '')
  if (!hunk) return { ...entry, hunk: '' }
  if (isGeneratedDiff(filePath, hunk)) {
    return { ...entry, hunk: '', generated: true, note: '生成或压缩文件，差异不展示' }
  }
  const budget = Math.max(0, Math.min(MAX_HUNK_CHARS, remaining))
  const out = []
  let used = 0
  const lines = hunk.split('\n')
  let i = 0
  for (; i < lines.length && i < maxLines; i += 1) {
    let line = lines[i]
    if (line.length > MAX_LINE_CHARS) {
      line = `${line.slice(0, MAX_LINE_CHARS)} …`
    }
    if (used + line.length + 1 > budget) break
    out.push(line)
    used += line.length + 1
  }
  if (i < lines.length) {
    const rest = lines.slice(i).filter(l => !/^\.\.\. \(\d+ more lines truncated\)$/.test(l)).length
    const already = Number((hunk.match(/\.\.\. \((\d+) more lines truncated\)$/) || [])[1] || 0)
    out.push(`... (${rest + already} more lines truncated)`)
  }
  return { ...entry, hunk: out.join('\n') }
}

export function clampDiffs(diffs, totalBudget = MAX_TOTAL_HUNK_CHARS) {
  if (!Array.isArray(diffs)) return []
  let remaining = Math.max(0, Number(totalBudget) || MAX_TOTAL_HUNK_CHARS)
  return diffs.map(entry => {
    const next = clampDiffEntry(entry, remaining)
    remaining = Math.max(0, remaining - String(next?.hunk || '').length)
    return next
  })
}

export function applyDiffBudget(diffs, maxBytes = DIFF_JSON_BUDGET) {
  const clamped = clampDiffs(diffs)
  if (byteLen(clamped) <= maxBytes) return clamped
  const stripped = clamped.map(entry => ({ ...entry, hunk: '', truncated: true }))
  if (byteLen(stripped) <= maxBytes) return stripped
  const out = []
  for (const entry of stripped) {
    out.push(entry)
    if (byteLen(out) > maxBytes) {
      out.pop()
      break
    }
  }
  return out
}

export function clampTimeline(timeline) {
  if (!Array.isArray(timeline)) return []
  return timeline.slice(-MAX_TIMELINE_ENTRIES).map(entry => (
    entry && typeof entry === 'object' && String(entry.event ?? '').length > MAX_TIMELINE_EVENT_CHARS
      ? { ...entry, event: clampText(entry.event, MAX_TIMELINE_EVENT_CHARS) }
      : entry
  ))
}

export function clampBuildChat(chat) {
  if (!Array.isArray(chat)) return []
  // #55: run-log rows (role 'run', src/shared/run-log.mjs) have their own budget, so a long run never evicts
  // the conversation rows and vice versa. Without run rows this is exactly the old slice(-MAX_CHAT_ENTRIES).
  let convLeft = MAX_CHAT_ENTRIES
  let runLeft = MAX_RUN_LOG_ENTRIES
  const keep = new Array(chat.length).fill(false)
  for (let i = chat.length - 1; i >= 0; i -= 1) {
    if (chat[i]?.role === 'run') { if (runLeft > 0) { keep[i] = true; runLeft -= 1 } }
    else if (convLeft > 0) { keep[i] = true; convLeft -= 1 }
  }
  return chat.filter((_, i) => keep[i]).map(entry => (
    entry && typeof entry === 'object' && String(entry.text ?? '').length > MAX_CHAT_ENTRY_CHARS
      ? { ...entry, text: clampText(entry.text, MAX_CHAT_ENTRY_CHARS) }
      : entry
  ))
}

export function clampTags(tags) {
  if (!Array.isArray(tags)) return []
  return tags
    .map(t => String(t || '').trim())
    .filter(Boolean)
    .slice(0, MAX_TAGS)
    .map(t => clampText(t, MAX_TAG_CHARS))
}

/** #364 A stored plan as the views may show it: only `content` and `status`, entries that are neither are left out. */
export function clampAgentTodos(todos) {
  if (!Array.isArray(todos)) return []
  const out = []
  for (const item of todos) {
    const content = clampText(String(item?.content ?? '').trim(), MAX_AGENT_TODO_CHARS)
    if (!content || !AGENT_TODO_STATUSES.includes(item.status)) continue
    out.push({ content, status: item.status })
    if (out.length === MAX_AGENT_TODOS) break
  }
  return out
}

export function clampOptions(options, maxLabelChars = MAX_QUESTION_TEXT_CHARS) {
  if (!Array.isArray(options)) return options
  const seen = new Set()
  return options.map((opt, idx) => {
    if (typeof opt === 'string') return clampText(opt, maxLabelChars)
    if (!opt || typeof opt !== 'object') return opt
    const label = clampText(opt.label ?? '', maxLabelChars)
    let id = String(opt.id ?? '').trim()
    if (!id) id = `opt-${idx + 1}`
    if (id.length > MAX_OPTION_ID_CHARS) id = clampText(id, MAX_OPTION_ID_CHARS)
    if (seen.has(id)) id = `opt-${idx + 1}`
    seen.add(id)
    return { ...opt, id, label }
  })
}

export function findOptionById(options, optionId) {
  if (!Array.isArray(options)) return null
  const target = String(optionId || '').trim()
  if (!target) return null
  for (let i = 0; i < options.length; i += 1) {
    const opt = options[i]
    if (typeof opt === 'string') {
      if (opt === target || `opt-${i + 1}` === target) return { id: `opt-${i + 1}`, label: opt }
    } else if (opt && typeof opt === 'object') {
      if (String(opt.id || '') === target || String(opt.label || '') === target) return opt
    }
  }
  return null
}

export function clampQuestion(question) {
  if (!question || typeof question !== 'object') return question
  const next = { ...question }
  for (const key of QUESTION_TEXT_KEYS) {
    if (typeof next[key] === 'string') next[key] = clampText(next[key], MAX_QUESTION_TEXT_CHARS)
  }
  if (Array.isArray(next.options)) next.options = clampOptions(next.options)
  return next
}

export function clampBrief(brief) {
  if (!brief || typeof brief !== 'object') return brief
  const next = { ...brief }
  for (const key of BRIEF_TEXT_KEYS) {
    if (typeof next[key] === 'string') next[key] = clampText(next[key], MAX_BRIEF_TEXT_CHARS)
  }
  if (Array.isArray(next.waitingOptions)) next.waitingOptions = clampOptions(next.waitingOptions)
  return next
}

export function findOversizedBriefFields(brief, limits = BRIEF_SOFT_LIMITS) {
  if (!brief || typeof brief !== 'object') return []
  const table = limits && typeof limits === 'object' ? limits : BRIEF_SOFT_LIMITS
  const out = []
  for (const field of BRIEF_TEXT_KEYS) {
    const val = brief[field]
    if (typeof val !== 'string') continue
    const suggested = Number(table[field] ?? MAX_BRIEF_TEXT_CHARS)
    if (!Number.isFinite(suggested) || suggested <= 0) continue
    if (val.length > suggested) {
      out.push({ field, chars: val.length, suggested })
    }
  }
  return out
}

export function todoCardStub(todo) {
  if (!todo || typeof todo !== 'object') return todo
  return {
    id: todo.id,
    projectId: todo.projectId,
    ...(todo.projectName ? { projectName: todo.projectName } : {}),
    number: todo.number,
    title: clampText(todo.title || '', MAX_TITLE_CHARS),
    kind: todo.kind || 'code',
    phase: todo.phase || 'todo',
    ...(todo.dependsOn?.length ? { dependsOn: todo.dependsOn } : {}),
    topicId: todo.topicId || '',
    agentId: todo.agentId || '',
    reviewerAgentId: todo.reviewerAgentId || '',
    activeConfigId: todo.activeConfigId || '',
    reviewActiveConfigId: todo.reviewActiveConfigId || '',
    branchName: todo.branchName || '',
    worktreePath: todo.worktreePath || '',
    reviewSha: todo.reviewSha || '',
    mergeCommitSha: todo.mergeCommitSha || '',
    lastError: clampText(todo.lastError || '', 300),
    ...(todo.lastErrorRemedy ? { lastErrorRemedy: clampText(todo.lastErrorRemedy, 120) } : {}),
    ...(todo.lastErrorCode ? { lastErrorCode: String(todo.lastErrorCode) } : {}),
    diffCount: Array.isArray(todo.diffs) ? todo.diffs.length : Number(todo.diffCount || 0),
    hasQuestion: Boolean(todo.phase === 'confirm' && todo.question && !todo.question.answeredAt),
    hasPlan: Boolean(todo.plan),
    testGate: todo.testGate ? { executed: Boolean(todo.testGate.executed), exitCode: todo.testGate.exitCode, headSha: todo.testGate.headSha || '', ...(todo.testGate.scope ? { scope: todo.testGate.scope } : {}), summary: clampText(todo.testGate.summary || '', 240) } : null,
    review: todo.review
      ? {
          verdict: todo.review.verdict || '',
          summary: clampText(todo.review.summary || '', 240),
          reviewedAt: todo.review.reviewedAt || 0,
          ...(todo.review.stale ? { stale: true } : {}),
          ...(todo.review.staleReason ? { staleReason: clampText(todo.review.staleReason, 160) } : {}),
          ...(todo.review.reviewerAgentId ? { reviewerAgentId: todo.review.reviewerAgentId } : {}),
          ...(todo.review.reviewerModel ? { reviewerModel: todo.review.reviewerModel } : {}),
        }
      : null,
    modelState: todo.modelState || null,
    reviewModelState: todo.reviewModelState || null,
    deliverable: typeof todo.deliverable?.delivered === 'boolean'
      ? {
          delivered: Boolean(todo.deliverable.delivered),
          reason: todo.deliverable.reason || '',
          hint: clampText(todo.deliverable.hint || '', 200),
          gateOwner: todo.deliverable.gateOwner || '',
        }
      : null,
    deployApprovedAt: Number(todo.deployApprovedAt || 0),
    unreviewedMergeAskSha: todo.unreviewedMergeAskSha || '',
    ...(todo.quotaFailCount ? { quotaFailCount: Number(todo.quotaFailCount) } : {}),
    ...(todo.quotaBlockedAt ? { quotaBlockedAt: Number(todo.quotaBlockedAt) } : {}),
    ...(todo.gateOwner ? { gateOwner: todo.gateOwner } : {}),
    ...(todo.stall ? { stall: todo.stall } : {}),
    ...(todo.liveActivity ? { liveActivity: todo.liveActivity } : {}),
    ...(todo.progress ? { progress: clampText(todo.progress, MAX_TODO_PROGRESS_CHARS) } : {}),
    ...(Number(todo.progressUpdatedAt || 0) > 0 ? { progressUpdatedAt: Number(todo.progressUpdatedAt) } : {}),
    ...(todo.agentTodos?.length ? { agentTodos: clampAgentTodos(todo.agentTodos) } : {}),
    tags: clampTags(todo.tags || []),
    archived: Boolean(todo.archived),
    laneEnteredAt: Number(todo.laneEnteredAt || todo.createdAt || 0),
    createdAt: todo.createdAt || 0,
    updatedAt: todo.updatedAt || 0,
    stub: true,
  }
}

export function fitTodoDetail(detail, budget = TODO_DETAIL_BUDGET) {
  if (!detail || typeof detail !== 'object') return detail
  const copy = structuredClone(detail)
  if (byteLen(copy) <= budget) return copy
  if (Array.isArray(copy.diffs)) copy.diffs = applyDiffBudget(copy.diffs, Math.floor(budget * 0.45))
  if (byteLen(copy) <= budget) return copy
  if (Array.isArray(copy.buildChat)) copy.buildChat = clampBuildChat(copy.buildChat).slice(-12)
  if (Array.isArray(copy.timeline)) copy.timeline = clampTimeline(copy.timeline).slice(-30)
  if (byteLen(copy) <= budget) return copy
  if (Array.isArray(copy.diffs)) copy.diffs = copy.diffs.map(d => ({ ...d, hunk: '', truncated: true }))
  if (typeof copy.spec === 'string' && copy.spec.length > 4000) copy.spec = clampText(copy.spec, 4000)
  if (byteLen(copy) <= budget) return copy
  if (Array.isArray(copy.buildChat)) {
    copy.buildChat = copy.buildChat.slice(-6).map(e => (
      e && typeof e === 'object' && typeof e.text === 'string' ? { ...e, text: clampText(e.text, 400) } : e
    ))
  }
  if (typeof copy.spec === 'string' && copy.spec.length > 1500) copy.spec = clampText(copy.spec, 1500)
  return copy
}

export function fitSnapshotBudget(snapshot, budget = SNAPSHOT_BUDGET) {
  if (!snapshot || typeof snapshot !== 'object') return snapshot
  const out = structuredClone(snapshot)
  if (byteLen(out) <= budget) return out

  // Stage 1: drop diff hunks from todos
  if (Array.isArray(out.todos)) {
    out.todos = out.todos.map(t => (Array.isArray(t.diffs) ? { ...t, diffs: t.diffs.map(d => ({ ...d, hunk: '', truncated: true })) } : t))
  }
  if (byteLen(out) <= budget) return out

  // Stage 2: shrink todos into stubs
  if (Array.isArray(out.todos)) {
    out.todos = out.todos.map(todoCardStub)
  }
  if (byteLen(out) <= budget) return out

  // Stage 3: cap topic messages in snapshot
  if (Array.isArray(out.topics)) {
    out.topics = out.topics.map(t => {
      if (!Array.isArray(t.messages) || t.messages.length <= 10) return t
      const omitted = Number(t.messagesOmitted || 0) + (t.messages.length - 10)
      return { ...t, messages: t.messages.slice(-10), messagesOmitted: omitted }
    })
  }
  if (byteLen(out) <= budget) return out

  // Stage 4: trim topic message body lengths
  if (Array.isArray(out.topics)) {
    out.topics = out.topics.map(t => ({
      ...t,
      messages: Array.isArray(t.messages) ? t.messages.slice(-5).map(m => ({ ...m, content: clampText(m.content || '', 1200) })) : [],
    }))
  }
  return out
}
