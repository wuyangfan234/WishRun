// Registers all 56 native infinite-code workbench MCP tools into a Map compatible with src/mcp-bridge.mjs.
// Each tool entry follows `{ name, description, inputSchema, readOnly, execute(args, run) }`.
import { isDeployKind, normalizeTodoKind } from './text-deliverable.mjs'
import { CARD_KINDS, CARD_STATUSES } from './cards.mjs'
import { ARTIFACT_ID_RE, ARTIFACT_LIMITS, createArtifactService, resolveSourceDir } from './artifacts.mjs'
import { topicWorkspace } from './project-setup.mjs'
import { documentIndexHash, documentInInjectionScope, documentInReadScope } from './document-index.mjs'
import { memoryContentHash, summarizeAgentTodos } from './memory-ops.mjs'
import { knowledgeReadScopes, memoryInScope } from './knowledge-scope.mjs'
import { DEFAULT_QUERY_RANKING, QUERY_RANKINGS, queryKnowledge } from './knowledge-search.mjs'
import { EXTERNAL_WAIT_ACTIONS, EXTERNAL_WAIT_KINDS, EXTERNAL_WAIT_LIMITS } from './external-waits.mjs'
import { formatShanghaiMinute } from './schedule-engine.mjs'
import {
  AGENT_TODO_STATUSES,
  BRIEF_SOFT_LIMITS,
  MAX_AGENT_TODOS,
  MAX_AGENT_TODO_CHARS,
  MAX_DOCUMENT_CONTENT_CHARS,
  MAX_TAG_CHARS,
  MAX_TAGS,
  MAX_TITLE_CHARS,
  MAX_TODO_PROGRESS_CHARS,
  SNAPSHOT_BUDGET,
  TOPIC_MESSAGES_BUDGET,
  clampText,
  findOversizedBriefFields,
} from './diff-budget.mjs'
import { deliverableBaseDir } from '../shared/local-file-kinds.mjs'
import { createPreviewSigner, previewUrls } from '../shared/preview-token.mjs'
import { countReplyChars, documentReference, documentUrl } from '../shared/reply-length.mjs'
import { SPEED_MODES } from '../shared/speed-mode.mjs'

const COMPLETION_REPORT_SUFFIX = '（交付报告）'
const knowledgeQuery = {
  query: { type: 'string', description: '混合检索中文、代码标识符、路径、精确 ID 或 #卡号。空白沿用原顺序，无匹配返回空。' },
  ranking: { type: 'string', enum: QUERY_RANKINGS, default: DEFAULT_QUERY_RANKING, description: 'bm25 或 lexical 按相关性排序并返回 snippet、matchedFields、source，literal 恢复字面子串过滤。' },
}
const ASK_USER_ARG_KEYS = Object.freeze(new Set([
  'todo_id', 'topic_id', 'card_id', 'lifecycle_id',
  'title', 'why', 'summary', 'body', 'recommendation',
  'options', 'questions', 'evidence', 'risk',
]))
const CREATE_CARD_ARG_KEYS = Object.freeze(new Set([
  'card_id', 'lifecycle_id', 'kind', 'project_id', 'topic_id', 'todo_id',
  'title', 'summary', 'why', 'body', 'recommendation',
  'options', 'questions', 'evidence', 'risk', 'actions', 'after_steps', 'reason',
]))
const DELIVERY_SNAPSHOT_ARG_KEYS = Object.freeze(new Set(['todo_id', 'project_id', 'topic_id', 'include_completed', 'limit']))
// The only writes a topic executor session may make. Both stay inside its own topic.
const EXECUTOR_WRITE_TOOLS = new Set(['save_document', 'publish_artifact'])
const TODO_READ_TOOLS = new Set(['get_todo_detail', 'get_todo_conversation', 'get_todo_diff'])
const PROJECT_READ_TOOLS = new Set([...TODO_READ_TOOLS, 'list_todos', 'list_projects', 'list_schedules', 'inspect_project_repo'])
const CHIEF_SAFE_OPS_AUDIT = 'chief_safe_ops_audit'
const CHIEF_SAFE_OPS_AUDIT_MAX = 50
const WRITE_TODOS_REMINDER = '已完成步骤请及时再次调用 write_todos 更新状态，收尾前确保所有完成项为 completed。'
const DEFAULT_TODO_LIST_LIMIT = 50
const MAX_TODO_LIST_LIMIT = 100
const MAX_ARTIFACT_FILES_LISTED = 200
const DEFAULT_TOPIC_MESSAGES_LIMIT = 50
const MAX_TOPIC_MESSAGES_LIMIT = 200
const RECEIPT_MAX_CHARS = 8000
// Longest timeline event and failed test name. The first length that keeps the receipt in its budget is used.
const RECEIPT_LINE_CHARS = Object.freeze([300, 120, 40])
const RECEIPT_TIMELINE_ENTRIES = 8
const RECEIPT_DELIVERABLE_CHARS = 2000 // what a delivery report quotes
const ERROR_MAX_CHARS = 4000
const ERROR_HEAD_CHARS = 2000
const ERROR_TAIL_CHARS = 1800
const DETAIL_INCLUDES = Object.freeze(['spec', 'diffs', 'timeline', 'build_chat', 'all'])
const DETAIL_TEXT_CHARS = 2000 // spec and plan
const DETAIL_TIMELINE_ENTRIES = 15
const DETAIL_CHAT_ENTRIES = 2
const DETAIL_CHAT_CHARS = 500
const DETAIL_DIFF_FILES = 200
const PROMPT_FOLD_CHARS = 500
const PROMPT_HEAD_CHARS = 300
const PROMPT_TAIL_CHARS = 200
const DIFF_HUNKS_CHARS = 30_000 // up to here get_todo_diff sends the hunks unasked
const DIFF_FILE_HUNK_CHARS = 60_000
const DEFAULT_MEMORY_LIST_LIMIT = 50
const MAX_MEMORY_LIST_LIMIT = 200
const MEMORY_PREVIEW_CHARS = 120
const AGENT_DESCRIPTION_CHARS = 160
const SAFE_TOPIC_META_KEYS = Object.freeze([
  'kind', 'role', 'agentId', 'agentName', 'automatedWake', 'trigger', 'todoId',
  'expectedPhase', 'scheduleId', 'coalesced', 'coalescedCount', 'coalescedTodoIds',
  'stopReason', 'charCount', 'proseChars', 'visualBlocks', 'replyLimit', 'overLength', 'docRefs',
  'durationMs', 'from', 'to', 'running', 'freshSessionNext', 'pendingQueue',
  'stopUnconfirmed', 'queued',
])

export const NATIVE_MCP_TOOL_NAMES = Object.freeze([
  'list_projects',
  'inspect_project_repo',
  'list_agents',
  'list_todos',
  'create_todo',
  'update_todo',
  'run_build',
  'get_todo_conversation',
  'get_todo_detail',
  'get_todo_diff',
  'run_review',
  'ask_user',
  'confirm_plan',
  'message_todo',
  'merge_build',
  'retry_merge',
  'watch_todos',
  'cancel_build',
  'complete_todo',
  'rename_topic',
  'update_topic_brief',
  'set_topic_project',
  'get_system_config',
  'configure_chief',
  'configure_agent',
  'delete_agent',
  'release_agent_cooldown',
  'configure_project',
  'import_github_project',
  'list_memories',
  'get_memory',
  'manage_memory',
  'propose_memory',
  'curate_memories',
  'list_schedules',
  'create_schedule',
  'update_schedule',
  'delete_schedule',
  'save_document',
  'list_documents',
  'get_document',
  'get_topic_messages',
  'delete_todo',
  'update_todo_progress',
  'list_cards',
  'get_card',
  'create_card',
  'get_delivery_snapshot',
  'publish_artifact',
  'list_artifacts',
  'read_artifact',
  'write_todos',
  'wait_for_external',
  'resume_topic_queue',
  'reopen_todo',
  'close_todo',
])

function ok(data, content = '') {
  return {
    ok: true,
    data,
    content: content || JSON.stringify(data),
  }
}

// Both ends of a long text. `note` words how many characters are missing between them.
function keepEnds(text, head, tail, note) {
  return `${text.slice(0, head).toWellFormed()}\n…[${note(text.length - head - tail)}]…\n${text.slice(-tail).toWellFormed()}`
}

// #442 An error can carry a whole stderr (a Git hook printing thousands of lines). Its start names the step that
// failed, its end the reason.
function clampError(message) {
  const text = String(message || 'tool execution failed')
  if (text.length <= ERROR_MAX_CHARS) return text
  return keepEnds(text, ERROR_HEAD_CHARS, ERROR_TAIL_CHARS, n => `中间省略 ${n} 字符；完整错误已截断保护上下文`)
}

function fail(message, data = undefined) {
  return {
    ok: false,
    error: clampError(message),
    ...(data !== undefined ? { data } : {}),
  }
}

// ---- #442 Receipts: what a write tool sends to the model ----
// The bridge forwards only `content`, so the write tools put a receipt there. `data`, read by callers in this process,
// stays the whole result.
const arrayOf = value => (Array.isArray(value) ? value : [])

function gateReceipt(gate, configured, lineChars) {
  const executed = Boolean(gate?.executed)
  const exitCode = executed && typeof gate.exitCode === 'number' ? gate.exitCode : null // a skipped gate has no rc
  return {
    configured,
    executed,
    passed: exitCode === 0,
    exitCode,
    ...(gate ? {
      durationMs: gate.durationMs,
      headSha: gate.headSha || '',
      scope: executed ? (gate.scope || 'full') : '',
      summary: clampText(gate.summary, 500),
      failureCount: Number(gate.failureCount || 0),
      failures: arrayOf(gate.failures).slice(0, 5).map(line => clampText(line, Math.min(200, lineChars))),
    } : {}),
  }
}

function reviewReceipt({ review, reviewSha }) {
  if (!review) return { present: false }
  const summary = String(review.summary || '')
  return {
    present: true,
    verdict: review.verdict || '',
    approved: Boolean(review.verdict === 'APPROVED' && reviewSha && !review.stale),
    ...(review.stale ? { stale: true } : {}),
    reviewSha: reviewSha || '',
    reviewerAgentId: review.reviewerAgentId || '',
    reviewedAt: Number(review.reviewedAt || 0),
    summary: clampText(summary, 1000),
    ...(summary.length > 1000 ? { summaryChars: summary.length } : {}),
  }
}

function deliverableReceipt(deliverable) {
  if (!deliverable) return null
  const text = String(deliverable.text || '')
  return {
    delivered: deliverable.delivered,
    text: text.slice(0, RECEIPT_DELIVERABLE_CHARS).toWellFormed(),
    ...(text.length > RECEIPT_DELIVERABLE_CHARS ? { truncated: true, textChars: text.length } : {}),
    workspaceDir: deliverable.workspaceDir,
  }
}

function todoReceipt(todo, { gateConfigured, lineChars }) {
  const spec = String(todo.spec || '')
  const diffs = arrayOf(todo.diffs)
  const chat = arrayOf(todo.buildChat)
  const timeline = arrayOf(todo.timeline)
  const acceptance = arrayOf(todo.acceptance)
  const steps = summarizeAgentTodos(arrayOf(todo.agentTodos))
  const stat = todo.diffStat || {}
  const omitted = [
    spec && `spec ${spec.length} 字`,
    todo.plan && '实施方案',
    acceptance.length && `验收 ${acceptance.length} 条`,
    diffs.length && `差异正文 ${diffs.length} 个文件`,
    chat.length && `buildChat ${chat.length} 条`,
    timeline.length > RECEIPT_TIMELINE_ENTRIES && `更早的 timeline ${timeline.length - RECEIPT_TIMELINE_ENTRIES} 条`,
  ].filter(Boolean)
  return {
    id: todo.id,
    number: todo.number,
    title: clampText(todo.title, 120),
    projectId: todo.projectId,
    topicId: todo.topicId,
    kind: todo.kind,
    phase: todo.phase,
    agentId: todo.agentId,
    reviewerAgentId: todo.reviewerAgentId,
    ...(todo.dependsOn?.length ? { dependsOn: todo.dependsOn } : {}),
    branchName: todo.branchName,
    baseBranch: todo.baseBranch,
    baseSha: todo.baseSha,
    mergeCommitSha: todo.mergeCommitSha,
    reviewSha: todo.reviewSha,
    sessionId: todo.sessionId,
    reworkCount: todo.reworkCount,
    failedCount: todo.failedCount,
    progress: clampText(todo.progress, MAX_TODO_PROGRESS_CHARS),
    ...(todo.lastError ? { lastError: clampText(todo.lastError, 300) } : {}),
    ...(todo.question && !todo.question.answeredAt ? { question: { pending: true, title: clampText(todo.question.title, 100), answered: false } } : {}),
    testGate: gateReceipt(todo.testGate, gateConfigured, lineChars),
    review: reviewReceipt(todo),
    deliverable: deliverableReceipt(todo.deliverable),
    diffStat: { files: stat.files ?? diffs.length, additions: stat.additions, deletions: stat.deletions, headSha: stat.headSha },
    ...(steps.total ? { agentTodos: { total: steps.total, completed: steps.completed, inProgress: steps.inProgress } } : {}),
    timeline: timeline.slice(-RECEIPT_TIMELINE_ENTRIES).map(entry => ({ at: entry?.at, kind: entry?.kind, event: clampText(entry?.event, lineChars) })),
    specChars: spec.length,
    buildChatCount: chat.length,
    omitted: `精简回执${omitted.length ? `，未返回 ${omitted.join('、')}` : ''}。完整内容用 get_todo_detail 查看`,
  }
}

const driftReceipt = drift => ({
  baseBranch: drift.baseBranch,
  status: drift.status,
  recordedBaseSha: drift.recordedBaseSha,
  baseTipSha: drift.baseTipSha,
  headSha: drift.headSha,
  ahead: drift.ahead,
  behind: drift.behind,
  mergeable: drift.mergeable,
  conflictCount: drift.conflictCount,
  summary: clampText(drift.summary || drift.notice, 600),
})

/** The receipt text of a result that carries a card. The fields next to the card are kept, only their long parts are cut. */
function cardReceipt(result, gateConfigured) {
  const { todo, queueItem, baseDrift, discard } = result
  const render = lineChars => JSON.stringify({
    ...result,
    ...(todo ? { todo: todoReceipt(todo, { gateConfigured, lineChars }) } : {}),
    ...(queueItem ? { queueItem: { id: queueItem.id, status: queueItem.status, priority: queueItem.priority, reason: clampText(queueItem.reason, 200) } } : {}),
    ...(baseDrift ? { baseDrift: driftReceipt(baseDrift) } : {}),
    ...(discard?.failed?.length ? { discard: { ...discard, failed: discard.failed.map(entry => ({ ...entry, error: clampText(entry.error, 500) })) } } : {}),
  })
  let text = ''
  for (const lineChars of RECEIPT_LINE_CHARS) {
    text = render(lineChars)
    if (text.length <= RECEIPT_MAX_CHARS) break
  }
  return text
}

/** ask_user: which card is waiting and for what. The caller has just written the questions, so they are not repeated. */
function askReceipt({ todo, topic, card, ...rest }) {
  const evidence = arrayOf(card.evidence)
  const questions = arrayOf(card.questions)
  const unreadable = evidence.filter(item => [item, item?.before, item?.after].some(ref => ref?.exists === false)).length
  const { waitingOnYou, waitingTitle } = topic?.brief || {}
  return JSON.stringify({
    ...rest,
    ...(todo ? { todoId: todo.id, topicId: todo.topicId, phase: todo.phase } : {}),
    ...(topic ? {
      topic: {
        id: topic.id,
        title: topic.title,
        projectId: topic.projectId,
        running: topic.running,
        ...(waitingOnYou ? { waitingOnYou: clampText(waitingOnYou, 200) } : {}),
        ...(waitingTitle ? { waitingTitle: clampText(waitingTitle, 200) } : {}),
      },
    } : {}),
    card: {
      id: card.id,
      lifecycleId: card.lifecycleId,
      offerId: card.offerId,
      revision: card.revision,
      status: card.status,
      title: card.title,
      evidence: {
        count: evidence.length,
        labels: evidence.slice(0, 10).map(item => clampText(item?.label || item?.title || item?.originalName || item?.path || item?.kind, 60)),
        ...(unreadable ? { unreadable } : {}),
      },
    },
    question: {
      count: questions.length,
      prompt: clampText(questions[0]?.prompt, 200),
      options: arrayOf(questions[0]?.options).map(({ id, label, confirmUi }) => ({ id, label: clampText(label, 120), ...(confirmUi ? { confirmUi } : {}) })),
    },
    omitted: '精简回执，未返回题目全文与任务卡。完整决策卡用 get_card 查看',
  })
}

const topicReceipt = ({ id, title, projectId, brief, running }) => ({ id, title, projectId, brief, running })

// ---- #443 Summaries: what a read tool sends to the model unless it asks for the whole text ----
// `data` keeps the full result here as well.
const hunkCharsOf = diffs => diffs.reduce((sum, file) => sum + String(file?.hunk || '').length, 0)
const diffFile = ({ path, status, additions, deletions }) => ({ path, status, additions, deletions })

function questionSummary(question) {
  const { cardId, title, askedAt, answeredAt, answeredOptionId } = question
  return {
    cardId, title, askedAt, answeredAt, answeredOptionId,
    answeredText: clampText(question.answeredText, 500),
    recommendation: clampText(question.recommendation, 300),
    questionCount: arrayOf(question.questions).length || 1,
    options: arrayOf(question.options).map(({ id, label }) => ({ id, label: clampText(label, 120) })),
  }
}

/** get_todo_detail: every small field as it is, the long ones cut. The parts named in `include` stay whole. */
function todoSummary(todo, { gateConfigured, include }) {
  const { plan, question, testGate, review, deliverable, ...summary } = todo
  const spec = String(todo.spec || '')
  const planText = String(plan?.text || '')
  const diffs = arrayOf(todo.diffs)
  const timeline = arrayOf(todo.timeline)
  const chat = arrayOf(todo.buildChat)
  const shownChat = chat.filter(entry => String(entry?.text || '').trim()).slice(-DETAIL_CHAT_ENTRIES)
  const omitted = []
  const leaveOut = (part, excess, text) => { if (excess > 0) omitted.push(`${text}（传 include:['${part}'] 看全文）`) }

  if (!include.includes('spec')) {
    summary.spec = clampText(spec, DETAIL_TEXT_CHARS)
    leaveOut('spec', spec.length - DETAIL_TEXT_CHARS, `spec 后 ${spec.length - DETAIL_TEXT_CHARS} 字`)
  }
  if (!include.includes('diffs')) {
    const hunkChars = hunkCharsOf(diffs)
    const unlisted = diffs.length - DETAIL_DIFF_FILES
    summary.diffs = diffs.slice(0, DETAIL_DIFF_FILES).map(diffFile)
    leaveOut('diffs', hunkChars, `${diffs.length} 个文件的差异正文 ${hunkChars} 字符`)
    leaveOut('diffs', unlisted, `未列出的 ${unlisted} 个文件`)
  }
  if (!include.includes('timeline')) {
    const earlier = timeline.length - DETAIL_TIMELINE_ENTRIES
    summary.timeline = timeline.slice(-DETAIL_TIMELINE_ENTRIES)
      .map(entry => ({ at: entry?.at, kind: entry?.kind, event: clampText(entry?.event, RECEIPT_LINE_CHARS[0]) }))
    leaveOut('timeline', earlier, `更早的 timeline ${earlier} 条`)
  }
  if (!include.includes('build_chat')) {
    const others = chat.length - shownChat.length
    summary.buildChat = shownChat.map(({ at, role, text }) => ({ at, role, text: clampText(text, DETAIL_CHAT_CHARS) }))
    leaveOut('build_chat', others, `其余 buildChat ${others} 条`)
  }
  leaveOut('all', planText.length - DETAIL_TEXT_CHARS, `实施方案后 ${planText.length - DETAIL_TEXT_CHARS} 字`)

  return {
    ...summary,
    specChars: spec.length,
    buildChatCount: chat.length,
    ...(plan ? { plan: { ...plan, text: clampText(planText, DETAIL_TEXT_CHARS) } } : {}),
    ...(question ? { question: questionSummary(question) } : {}),
    testGate: {
      ...gateReceipt(testGate, gateConfigured, RECEIPT_LINE_CHARS[0]),
      ...(testGate?.baseDrift ? { baseDrift: driftReceipt(testGate.baseDrift) } : {}),
      // Why a gate failed is what its card is opened for, and no `include` part carries it.
      ...(testGate?.executed && testGate.exitCode !== 0 && testGate.outputTail ? { outputTail: testGate.outputTail } : {}),
    },
    review: reviewReceipt(todo),
    deliverable: deliverable ? { ...deliverableReceipt(deliverable), reason: deliverable.reason, hint: deliverable.hint } : null,
    workJournal: arrayOf(todo.workJournal).map(({ createdAt, eventKind, finalStatus, summary: text }) => ({ createdAt, eventKind, finalStatus, summary: clampText(text, 200) })),
    omitted: `默认摘要${omitted.length ? `，未返回 ${omitted.join('、')}` : ''}。门禁、审查、交付物等字段的原文传 include:['all']`,
  }
}

/** get_todo_conversation: the prompts this workbench wrote itself are most of a session. Only their ends are sent. */
function foldPrompts(conversation) {
  let promptTruncated = 0
  const fold = messages => arrayOf(messages).map(message => {
    if (message?.role !== 'user' || typeof message.content !== 'string' || message.content.length <= PROMPT_FOLD_CHARS) return message
    promptTruncated++
    return { ...message, content: keepEnds(message.content, PROMPT_HEAD_CHARS, PROMPT_TAIL_CHARS, n => `省略 ${n} 字`) }
  })
  const folded = { ...conversation, messages: fold(conversation.messages), reviewMessages: fold(conversation.reviewMessages) }
  return promptTruncated
    ? { ...folded, promptTruncated, promptNote: `${promptTruncated} 条 user 消息只保留首尾，传 include_prompts:true 看全文` }
    : folded
}

/** get_todo_diff: hunks are sent when they are few or asked for, otherwise the files with their sizes. */
function diffSummary(snapshot, { paths, includeHunks }) {
  const files = arrayOf(snapshot.diffs)
  if (paths.length) {
    const missingPaths = paths.filter(path => !files.some(file => file.path === path))
    const cut = file => {
      const { length } = String(file.hunk || '')
      return includeHunks || length <= DIFF_FILE_HUNK_CHARS ? file : {
        ...file, hunkChars: length,
        hunk: `${file.hunk.slice(0, DIFF_FILE_HUNK_CHARS).toWellFormed()}\n…[省略 ${length - DIFF_FILE_HUNK_CHARS} 字符，传 include_hunks:true 看全文]`,
      }
    }
    return {
      ...snapshot,
      diffs: files.filter(file => paths.includes(file.path)).map(cut),
      ...(missingPaths.length ? { missingPaths } : {}),
    }
  }
  const hunkChars = hunkCharsOf(files)
  if (includeHunks || hunkChars <= DIFF_HUNKS_CHARS) return snapshot
  return {
    ...snapshot,
    diffs: files.map(file => ({ ...diffFile(file), hunkChars: String(file.hunk || '').length })),
    hunksOmitted: `差异共 ${hunkChars} 字符已省略正文，传 include_hunks:true 或指定 paths 查看`,
  }
}

const memoryPreview = ({ id, title, category, scope, scopeId, status, updatedAt, content, snippet, matchedFields, source }) => ({
  id, title, category, scope, scopeId, status, updatedAt,
  preview: clampText(content, MEMORY_PREVIEW_CHARS),
  ...(matchedFields ? { snippet, matchedFields, source } : {}),
})

const cardSummary = card => ({
  id: card.id,
  kind: card.kind,
  status: card.status,
  title: clampText(card.title, 120),
  summary: clampText(card.summary, 200),
  todoId: card.todoId,
  topicId: card.topicId,
  questionCount: arrayOf(card.questions).length,
  optionCount: arrayOf(card.questions).reduce((sum, question) => sum + arrayOf(question?.options).length, 0),
  evidenceCount: arrayOf(card.evidence).length,
  updatedAt: card.updatedAt,
})

// #482 The other fields of a config stay open, as before.
const MODEL_CONFIGS_SCHEMA = Object.freeze({
  type: 'array',
  items: {
    type: 'object',
    properties: {
      speedMode: {
        type: 'string',
        enum: [...SPEED_MODES],
        description: '仅 Codex 生效。inherit=跟随 Codex 配置（默认），fast / ultrafast=高速档，配额消耗更高，off=标准速度。模型不支持时不生效并如实标记。改备选链时要带上原值，缺省按 inherit。',
      },
    },
  },
})

// A description is free text its owner may have put credentials in, so the model sees no more than it needs to pick.
function agentSummary({ systemPrompt, description, modelConfigs, avatar, baseUrl, createdAt, updatedAt, ...agent }) {
  const { length } = String(description || '')
  return {
    ...agent,
    description: clampText(description, AGENT_DESCRIPTION_CHARS),
    ...(length > AGENT_DESCRIPTION_CHARS ? { descriptionTruncated: true, descriptionChars: length } : {}),
    systemPromptChars: String(systemPrompt || '').length,
    modelConfigs: arrayOf(modelConfigs).map(({ id, label, harness, model, effort, speedMode }) => ({
      id, label, harness, model, effort,
      ...(speedMode && speedMode !== 'inherit' ? { speedMode } : {}), // a config that names none follows Codex
    })),
  }
}

// set_topic_project: what the chief needs about the target project right after switching (read-only, no memories).
function topicProjectSummary(db, project) {
  const agentName = id => (id && db.getAgent(id)?.name) || ''
  return {
    id: project.id,
    name: project.name,
    displayName: project.displayName || project.name,
    mode: project.mode,
    defaultBranch: project.defaultBranch || '',
    ownerAgentId: project.ownerAgentId || '',
    ownerAgentName: agentName(project.ownerAgentId),
    reviewerAgentId: project.reviewerAgentId || '',
    reviewerAgentName: agentName(project.reviewerAgentId),
    testCommand: project.testCommand || '',
    autoDispatch: Boolean(project.autoDispatch),
    autoReviewAfterGate: Boolean(project.autoReviewAfterGate),
    autoReworkOnChangesRequested: Boolean(project.autoReworkOnChangesRequested),
    autoMergeAfterReview: Boolean(project.autoMergeAfterReview),
    requireHumanForDeploy: project.requireHumanForDeploy !== false,
    requireUiConfirm: Boolean(project.requireUiConfirm),
  }
}

const ADMIN_TOOLS = new Set(['configure_chief', 'configure_agent', 'delete_agent'])

export function registerNativeMcpTools(orchestrator, targetMap = new Map()) {
  const tools = targetMap instanceof Map ? targetMap : new Map()

  const callerSessionId = run => String(run?.identity?.sessionId || '')
  const callerTodoOf = run => {
    const sid = callerSessionId(run)
    return sid ? orchestrator.db.getTodoBySessionId(sid) : null
  }
  // #578 The account the calling session works for. Undefined while the workbench has one account.
  const accountOf = run => readScopes(run).accountId
  const isRetiredWorker = run => {
    const sid = callerSessionId(run)
    return Boolean(sid && orchestrator.isRetiredCardSession?.(sid))
  }
  const isChiefCaller = run => {
    if (isRetiredWorker(run)) return false
    const sid = callerSessionId(run)
    if (!sid || !sid.trim()) return false
    if (callerTodoOf(run)) return false
    const ctx = orchestrator.sessionContext?.(sid)
    const role = String(ctx?.role || '')
    if (role && role !== 'chief') return false
    return role === 'chief' || Boolean(orchestrator.db?.getTopicBySessionId?.(sid))
  }
  const hasGate = todo => Boolean(String((todo && orchestrator.db.getProject(todo.projectId))?.testCommand || '').trim())
  const okCard = result => ok(result, cardReceipt(result, hasGate(result.todo)))

  function projectReadScope(run) {
    // The bridge always supplies identity, even for an empty session id. Only identity-free, in-process
    // calls keep their original unrestricted reads. Resolve the binding afresh on every request.
    if (!run?.identity) return null
    const scope = topicReadScope(run)
    // A generic session's project field alone must not grant a new role access to project tools.
    if (scope?.role === 'project' && !['custom', 'tidy'].includes(scope.sessionRole)) return { role: 'none' }
    return scope
  }

  // This lookup matches both ids without loading the target's conversation or touching its worktree.
  const todoInProject = (id, projectId) => Boolean(projectId && typeof id === 'string' && orchestrator.db.getTodoNumber(id, projectId) != null)

  function projectReadRefusal(name, args, scope) {
    const { projectId } = scope
    if (TODO_READ_TOOLS.has(name)) {
      return todoInProject(args.todo_id, projectId) ? null : fail(`Todo not found: ${args.todo_id}`)
    }
    if (projectId && (!args.project_id || args.project_id === projectId)) return null
    // An empty project filter means "all" to the database. Never pass it through for a denied scope.
    if (name === 'list_todos') return ok({ hasMore: false, nextCursor: '', todos: [] })
    if (name === 'list_schedules') return ok({ schedules: [] })
    if (name === 'list_projects') return args.project_id ? fail(`Project not found: ${args.project_id}`) : ok({ projects: [] })
    return fail('项目未配置 repoPath') // inspect_project_repo, same as a missing project
  }

  // A visible card can depend on a card in another project. Its id and blocking summary have the same scope.
  function visibleDependencies(todo, scope) {
    if (!scope || !todo.dependsOn?.length) return todo
    const dependsOn = todo.dependsOn.filter(id => todoInProject(id, scope.projectId))
    return { ...todo, dependsOn, blockedBy: todo.blockedBy?.filter(dep => dependsOn.includes(dep.id)) }
  }

  function register({ name, description, inputSchema, readOnly = false, workerAllowed = false, execute }) {
    tools.set(name, {
      name,
      description,
      inputSchema: inputSchema || { type: 'object', properties: {} },
      readOnly: Boolean(readOnly),
      execute: async (args = {}, run = {}) => {
        try {
          if (!readOnly && isRetiredWorker(run)) {
            return fail(`权限不足：该任务卡会话已被替换或删除，禁止调用写工具 ${name}`)
          }
          const role = !readOnly && orchestrator.sessionContext?.(callerSessionId(run))?.role
          if (role === 'executor' && !EXECUTOR_WRITE_TOOLS.has(name)) return fail('执行会话仅可写入本话题产物')
          if (!readOnly && !workerAllowed && (callerTodoOf(run) || (role && role !== 'chief'))) {
            return fail(`权限不足：任务卡执行/审查会话无权调用总管写工具 ${name}`)
          }
          // Only the administrator changes a team or the Chief. The other accounts' Chiefs use what they were given.
          if (ADMIN_TOOLS.has(name) && accountOf(run)) return fail(`权限不足：${name} 只对管理员账号开放，请让管理员在工作台修改`)
          const scope = readOnly && PROJECT_READ_TOOLS.has(name) ? projectReadScope(run) : null
          if (scope) {
            const refusal = projectReadRefusal(name, args || {}, scope)
            if (refusal) return refusal
          }
          return await execute(args || {}, run || {}, scope)
        } catch (err) {
          // Preserve these refusal codes in the text seen by MCP clients.
          if ((name === 'complete_todo' && err?.code === 'COMPLETE_REFUSED')
            || (name === 'close_todo' && err?.code === 'ITEM_HAS_OPEN_WORK')) {
            return fail(`${err.code}：${err.message}`)
          }
          return fail(err?.message || String(err))
        }
      },
    })
  }

  // 1. list_projects
  register({
    name: 'list_projects',
    description: '列出当前会话可见的项目（含专属主程 ownerAgentId/ownerAgentName、默认审查官、项目模式与自动化红线开关），或按 project_id 获取单个项目配置。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { project_id: { type: 'string', description: '可选，按项目 ID 过滤' } },
    },
    execute: async (args, run, scope) => {
      const agentsById = new Map(orchestrator.db.listAgents({ accountId: accountOf(run) }).map(a => [a.id, a.name || a.id]))
      const annotate = p => ({
        ...p,
        ownerAgentName: p.ownerAgentId ? (agentsById.get(p.ownerAgentId) || '') : '',
        reviewerAgentName: p.reviewerAgentId ? (agentsById.get(p.reviewerAgentId) || '') : '',
      })
      if (args.project_id || scope) {
        const p = orchestrator.db.getProject(scope?.projectId || args.project_id)
        if (!args.project_id && (!p || p.systemKey)) return ok({ projects: [] }) // listProjects omits system projects
        return p ? ok({ projects: [annotate(p)] }) : fail(`Project not found: ${args.project_id}`)
      }
      return ok({ projects: orchestrator.db.listProjects({ accountId: accountOf(run) }).map(annotate) })
    },
  })

  // 2. inspect_project_repo
  register({
    name: 'inspect_project_repo',
    description: '只读检查项目的 Git 仓库状态、分支与最近提交。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      required: ['project_id'],
      properties: { project_id: { type: 'string' } },
    },
    execute: async args => ok(await orchestrator.inspectProjectRepo({ projectId: args.project_id })),
  })

  // 3. list_agents
  register({
    name: 'list_agents',
    description: '列出所有已配置 Agent 及其所属项目（ownedProjects）、当前并发在飞数、原生 harness、备选链与冷却状态。注意：所有执行 Agent 均支持多张任务卡同时并发执行（concurrentCapable=true），严禁跨项目混用其他项目专属主程。默认不返回 systemPrompt，description 只给前 160 字预览，备选链只列标识、引擎与模型。用 configure_agent 改这些字段前先传 full:true 取全文，不要把预览写回。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { full: { type: 'boolean', default: false, description: '返回完整的 systemPrompt、description 与备选链配置' } },
    },
    execute: async (args, run) => {
      const accountId = accountOf(run)
      const ownedByAgent = new Map()
      for (const p of orchestrator.db.listProjects({ accountId })) {
        if (!p.ownerAgentId) continue
        const list = ownedByAgent.get(p.ownerAgentId) || []
        list.push({ id: p.id, name: p.displayName || p.name })
        ownedByAgent.set(p.ownerAgentId, list)
      }
      const agents = orchestrator.db.listAgents({ accountId }).map(a => {
        const ownedProjects = ownedByAgent.get(a.id) || []
        const load = typeof orchestrator.getAgentLoadStats === 'function'
          ? orchestrator.getAgentLoadStats(a.id)
          : { inFlightBuilds: 0, inFlightReviews: 0 }
        return {
          ...a,
          ownedProjects,
          isProjectDedicated: ownedProjects.length > 0,
          inFlightBuilds: load.inFlightBuilds,
          inFlightReviews: load.inFlightReviews,
          concurrentCapable: a.role !== 'chief',
        }
      })
      return ok({ agents }, args.full ? '' : JSON.stringify({ agents: agents.map(agentSummary) }))
    },
  })

  // 4. list_todos
  register({
    name: 'list_todos',
    description: '按最近更新顺序列出任务卡摘要，可按 project_id、topic_id、phase 过滤。hasMore 为 true 时保留筛选条件，把 nextCursor 传给 cursor 继续查。详情用 get_todo_detail。话题已绑定项目时，查临时卡需显式传 topic_id，并省略 project_id。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        topic_id: { type: 'string' },
        phase: { type: 'string' },
        all_projects: { type: 'boolean', description: '查询当前会话可见的所有项目，不扩大读取权限' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_TODO_LIST_LIMIT, default: DEFAULT_TODO_LIST_LIMIT },
        cursor: { type: 'string', description: '上一页返回的 nextCursor' },
      },
    },
    execute: async (args, run, scope) => {
      let projectId = scope?.projectId || String(args.project_id || '')
      if (!projectId && !args.all_projects && !args.topic_id) {
        const topic = orchestrator.db.getTopicBySessionId(callerSessionId(run))
        if (topic?.projectId) projectId = topic.projectId
      }
      let limit = args.limit ?? DEFAULT_TODO_LIST_LIMIT
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TODO_LIST_LIMIT) return fail(`limit 必须是 1 至 ${MAX_TODO_LIST_LIMIT} 的整数`)
      const filters = {
        projectId,
        topicId: args.topic_id || '',
        phases: args.phase ? [args.phase] : null,
        projection: 'summary',
        cursor: args.cursor,
        accountId: accountOf(run),
      }
      // Leave room for JSON-RPC escaping under Hermes' 10 MiB HTTP cap. If dependency information
      // dominates the page, query a smaller page so its cursor still follows the last returned row.
      for (;;) {
        const { todos, hasMore, nextCursor } = orchestrator.db.listTodosPage({ ...filters, limit })
        const visible = scope ? todos.map(todo => visibleDependencies(todo, scope)) : todos
        const data = { hasMore, nextCursor, todos: orchestrator.annotateTodosForListing?.(visible) ?? visible }
        const content = JSON.stringify(data)
        if (Buffer.byteLength(content) <= SNAPSHOT_BUDGET) return ok(data, content)
        if (todos.length <= 1) return fail('单张任务卡的摘要过大，请用 get_todo_detail 查询。')
        limit = Math.floor(todos.length / 2)
      }
    },
  })

  // 5. create_todo
  register({
    name: 'create_todo',
    description: '创建任务卡并可选绑定管理话题。非项目工作请引导用户在话题内切换执行 Agent，不建卡。兼容旧流程的临时任务默认存 workspace/adhoc/<卡号>/，绝对路径见 deliverable.workspaceDir。项目已绑定专属主程时推荐省略 agent_id 由内核自动路由（同一专属主程支持多张无依赖卡同时并发）；有先后依赖请传 depends_on（todo_id 数组）。',
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        project_id: { type: 'string', description: '目标项目 ID' },
        tags: { type: 'array', items: { type: 'string' } },
        topic_id: { type: 'string', description: '可选，管理话题 ID（留空默认取当前调用话题）' },
        title: { type: 'string', description: '简洁清晰的任务卡标题' },
        spec: { type: 'string', description: '完整任务规格、边界约束与文件路径说明' },
        kind: { type: 'string', enum: ['code', 'question', 'content', 'deploy', 'research', 'ops'], description: 'code=隔离worktree+门禁+审查+合入；question/content/research/ops=非代码文本交付（complete_todo收口）；deploy=受部署人工红线保护' },
        with_plan: { type: 'boolean', description: '为 true 时先输出实施方案等待确认再改代码' },
        agent_id: { type: 'string', description: '临时任务必填。项目任务留空自动绑定项目专属主程（owner_agent_id）。项目已有专属主程时默认禁止外派通用开发 Agent，严禁跨项目借用其他项目专属主程；同一专属主程支持多卡并发。' },
        allow_agent_override: { type: 'boolean', description: '仅当同项目确需细分专职 Agent 或用户本轮明确授权借调时设为 true（禁止因原主程在忙或为并行而借调通用开发 Agent）' },
        override_reason: { type: 'string', description: 'allow_agent_override=true 时必填的具体原因（至少 4 字）' },
        reviewer_agent_id: { type: 'string', description: '可选，留空自动使用项目默认审查官' },
        depends_on: { type: 'array', items: { type: 'string' }, description: '可选，前置依赖任务卡的 todo_id 数组（如 ["td-xxxx"]，勿传 #编号）；前序完工后内核自动解锁' },
        acceptance: { type: 'array', items: { type: 'string' }, description: '逐条验收清单' },
      },
    },
    execute: async (args, run) => {
      // #431 An id that names no topic (a project id, once) is never stored: no wake of the card would arrive.
      const named = args.topic_id ? orchestrator.db.getTopic(args.topic_id) : null
      const topic = named || orchestrator.db.getTopicBySessionId(callerSessionId(run))
      if (args.topic_id && !topic) return fail(`Topic not found: ${args.topic_id}（topic_id 须为话题 ID，不确定时留空）`)
      const res = await orchestrator.createTodo({
        projectId: args.project_id,
        topicId: topic?.id || '',
        title: args.title,
        spec: args.spec || '',
        tags: args.tags,
        kind: args.kind || 'code',
        agentId: args.agent_id || '',
        reviewerAgentId: args.reviewer_agent_id || '',
        dependsOn: Array.isArray(args.depends_on) ? args.depends_on : undefined,
        acceptance: Array.isArray(args.acceptance) ? args.acceptance : [],
        withPlan: Boolean(args.with_plan),
        caller: 'chief',
        allowAgentOverride: Boolean(args.allow_agent_override),
        overrideReason: String(args.override_reason || ''),
      })
      return okCard({ todo: res.todo, ...(args.topic_id && !named ? { topicNotice: `topic_id ${args.topic_id} 不是有效话题，已改为当前话题 ${topic.id}` } : {}) })
    },
  })

  // 6. update_todo
  register({
    name: 'update_todo',
    description: '更新任务卡的标题、规格、类型、依赖或验收标准（禁止在 deploy 与非 deploy 类型之间互相修改）。',
    inputSchema: {
      type: 'object',
      required: ['todo_id'],
      properties: {
        todo_id: { type: 'string' },
        agent_id: { type: 'string', description: '临时卡只能传建卡时的执行者 ID，通常省略。' },
        title: { type: 'string' },
        spec: { type: 'string' },
        kind: { type: 'string' },
        reviewer_agent_id: { type: 'string' },
        depends_on: { type: 'array', items: { type: 'string' }, description: '前置任务卡的 todo_id 数组（如 ["td-xxxx"]，勿传 #编号）' },
        acceptance: { type: 'array', items: { type: 'string' } },
      },
    },
    execute: async args => {
      const cur = orchestrator.db.getTodo(args.todo_id)
      if (!cur) return fail(`Todo not found: ${args.todo_id}`)
      orchestrator.assertAdhocAgentUnchanged(cur, args.agent_id)
      orchestrator.assertAdhocAgentUnchanged(cur, args.agentId)
      if (args.kind !== undefined) {
        const nextKind = normalizeTodoKind(args.kind, cur.kind)
        if (isDeployKind(cur.kind) !== isDeployKind(nextKind)) {
          return fail('禁止通过 update_todo 在 deploy 与非 deploy 类型之间互相修改（部署红线）')
        }
      }
      let nextReviewerId
      if (args.reviewer_agent_id !== undefined) {
        const proj = orchestrator.db.getProject(cur.projectId)
        const revCheck = orchestrator.validateChiefReviewerDispatch({
          project: proj,
          todo: cur,
          requestedReviewerId: args.reviewer_agent_id,
          builderAgentId: cur.agentId || proj?.ownerAgentId || '',
          caller: 'chief',
        })
        nextReviewerId = revCheck.reviewerAgentId
      }
      const todo = orchestrator.db.updateTodo(args.todo_id, {
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.spec !== undefined ? { spec: args.spec } : {}),
        ...(args.kind !== undefined ? { kind: args.kind } : {}),
        ...(nextReviewerId !== undefined ? { reviewerAgentId: nextReviewerId } : {}),
        ...(args.depends_on !== undefined ? { dependsOn: args.depends_on } : {}),
        ...(args.acceptance !== undefined ? { acceptance: args.acceptance } : {}),
      })
      if (args.depends_on !== undefined && todo?.phase === 'queued') {
        await orchestrator.drainTodoQueue?.()
        return okCard({ todo: orchestrator.db.getTodo(args.todo_id) || todo })
      }
      return okCard({ todo })
    },
  })

  // 7. run_build
  register({
    name: 'run_build',
    description: '启动或排队执行任务卡构建（Git 仓库 code 卡独立 Git worktree + 独立分支 + 独立会话；非代码卡独立会话）。同一项目专属 Agent 完全支持同时并发承接多张无依赖任务卡（超全局并发上限时内核自动排队并自动出队），禁止为并行而改派通用 Agent。',
    inputSchema: {
      type: 'object',
      required: ['todo_id'],
      properties: {
        todo_id: { type: 'string', description: '任务卡 ID' },
        agent_id: { type: 'string', description: '临时任务沿用建卡时的执行者，不能改派。项目任务留空沿用卡片/项目专属主程；项目已绑专属主程时默认禁止外派通用 Agent，严禁跨项目借用其他项目专属主程' },
        allow_agent_override: { type: 'boolean', description: '仅当同项目细分专职或用户本轮明确授权借调时设为 true（禁止因原主程在忙或为并行借调通用 Agent）' },
        override_reason: { type: 'string', description: 'allow_agent_override=true 时必填的具体原因（至少 4 字）' },
        config_id: { type: 'string', description: '可选，指定该 Agent 的某条模型配置 ID' },
        with_plan: { type: 'boolean', description: '为 true 时先输出方案进入 confirm，不直接改码' },
        fresh: { type: 'boolean', description: '为 true 时丢弃旧会话上下文新开会话（仍保留 worktree），为 false 时沿用原会话。一般不传：上次因上下文超限失败时，内核会自动换一次新会话' },
      },
    },
    execute: async args => {
      // startBuild checks agent_id. A second spelling must not bypass it, even when both are present.
      if (args.agentId !== undefined) {
        const cur = orchestrator.db.getTodo(args.todo_id)
        if (cur) orchestrator.assertAdhocAgentUnchanged(cur, args.agentId)
      }
      return okCard(await orchestrator.startBuild({
        todoId: args.todo_id,
        agentId: args.agent_id,
        configId: args.config_id || '',
        explicitConfig: Boolean(args.config_id),
        withPlan: Boolean(args.with_plan),
        ...(args.fresh === undefined || args.fresh === null ? {} : { fresh: Boolean(args.fresh) }), // #415: left out = the kernel decides
        caller: 'chief',
        allowAgentOverride: Boolean(args.allow_agent_override),
        overrideReason: String(args.override_reason || ''),
      }))
    },
  })

  // 8. get_todo_conversation
  register({
    name: 'get_todo_conversation',
    description: '获取任务卡执行和审查会话的最近消息。超过 500 字的 user 消息（多为平台下发的任务书与提示词）默认只保留首尾，折叠条数见 promptTruncated，原文传 include_prompts:true。超出返回字节预算时，truncated 为 true，truncationNote 说明省略量。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      required: ['todo_id'],
      properties: {
        todo_id: { type: 'string' },
        limit: { type: 'number' },
        include_prompts: { type: 'boolean', default: false, description: '返回 user 消息原文，不折叠长提示词' },
      },
    },
    execute: async args => {
      // 工具直接返回 data 和 content，桥会把 content 再转义到 JSON-RPC 的 text。
      // 同时计入两份，既约束工具返回值，也覆盖线上转义开销。
      const data = await orchestrator.getTodoConversation(
        { todoId: args.todo_id, limit: args.limit },
        value => {
          const json = JSON.stringify(value)
          return Buffer.byteLength(json) + Buffer.byteLength(JSON.stringify(json))
        },
      )
      return ok(data, JSON.stringify(args.include_prompts ? data : foldPrompts(data)))
    },
  })

  // 9. get_todo_detail
  register({
    name: 'get_todo_detail',
    description: '获取任务卡详情。默认返回摘要：spec 前 2000 字、文件级 diff、末 15 条时间线、最近 2 条对话、门禁与审查结论、交付物前 2000 字、验收及基准分支前进/落后状态，omitted 写明省略了什么。需要原文时传 include，按需取 spec / diffs / timeline / build_chat 全文，all 返回完整详情（重型卡可达数十万字符）。只看门禁状态先用 get_delivery_snapshot。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      required: ['todo_id'],
      properties: {
        todo_id: { type: 'string' },
        include: { type: 'array', items: { type: 'string', enum: [...DETAIL_INCLUDES] }, description: '在默认摘要上补回全文的部分' },
      },
    },
    execute: async (args, run, scope) => {
      const include = args.include ?? []
      if (!Array.isArray(include) || !include.every(part => DETAIL_INCLUDES.includes(part))) {
        return fail(`include 必须是数组，可选值：${DETAIL_INCLUDES.join(' / ')}`)
      }
      const data = await orchestrator.getTodoDetail({ todoId: args.todo_id })
      if (scope) data.todo = visibleDependencies(data.todo, scope)
      if (include.includes('all')) return ok(data)
      // The detail as a whole keeps to a transport budget, which may have cut these parts. The card has them in full.
      const { spec, diffs, timeline, buildChat } = orchestrator.db.getTodo(data.todoId)
      const todo = todoSummary({ ...data.todo, spec, diffs, timeline, buildChat }, { gateConfigured: hasGate(data.todo), include })
      return ok(data, JSON.stringify({ ...data, todo }))
    },
  })

  // 10. get_todo_diff
  register({
    name: 'get_todo_diff',
    description: '实时采集任务卡 worktree 的最新 Git Diff 快照（基于 baseSha / merge-base 对比，附带基准分支前进/落后与冲突预检信息）。正文合计不超过 30000 字符时直接返回，超出时只列文件、增删行与每个文件的正文字符数，再用 paths 看指定文件，或用 include_hunks 取全部正文。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      required: ['todo_id'],
      properties: {
        todo_id: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' }, description: '只返回这些文件的差异（含正文），路径须与文件清单一致' },
        include_hunks: { type: 'boolean', default: false, description: '无论多大都返回正文' },
      },
    },
    execute: async args => {
      const paths = args.paths ?? []
      if (!Array.isArray(paths)) return fail('paths 必须是文件路径数组')
      const data = await orchestrator.refreshTodoDiff({ todoId: args.todo_id })
      return ok(data, JSON.stringify(diffSummary(data, { paths, includeHunks: Boolean(args.include_hunks) })))
    },
  })

  // 11. run_review
  register({
    name: 'run_review',
    description: '触发独立审查官（role=reviewer）会话对任务卡当前工作树进行只读审查并绑定 reviewSha；禁止指定总管或本卡执行主程自审。',
    inputSchema: {
      type: 'object',
      required: ['todo_id'],
      properties: {
        todo_id: { type: 'string' },
        reviewer_agent_id: { type: 'string', description: '可选，留空自动使用任务卡/项目默认审查官（仅限 role=reviewer）' },
      },
    },
    execute: async args => okCard(await orchestrator.runIndependentReview({
      todoId: args.todo_id,
      reviewerAgentId: args.reviewer_agent_id || '',
      caller: 'chief',
    })),
  })

  // 12. ask_user (#248 backward-compatible extension: multi-question, pro/con, recommended/default markers only, inline custom fallback, evidence, optional 7-dim risk)
  register({
    name: 'ask_user',
    description: '向用户发起声明式决策提问（支持单题旧契约或 questions[] 多题表单、选项 pro/con 取舍、recommended/default 仅标记不预选、每题行内手写兜底、evidence 对比图/流程图/状态图/对照图/文档引用与可选 7 维 risk 自评；任何需人类拍板的事项均应附图形化 evidence 以图为主、文字做结论与图注，严禁 HTML/JS/iframe 或伪造 facts）。传 todo_id 会把该任务卡挂起至 confirm；若仅在话题层面请用户拍板请只传 topic_id（勿传无关 todo_id）。审查/执行/已退役会话禁止调用。开启 requireUiConfirm 的仓库代码卡由主程先提交，再于门禁前附 before_after 真渲染截图，仅在单题单选的确认项设置 confirm_ui: true。用户亲选后，提交和截图未变且门禁通过即自动送独立审查。',
    workerAllowed: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        todo_id: { type: 'string' },
        topic_id: { type: 'string' },
        card_id: { type: 'string', description: '可选，原地修订同一张活跃决策卡（保留 lifecycle_id 并轮换新 offer_id）' },
        lifecycle_id: { type: 'string', description: '可选，按不可变 lifecycle_id 原地修订同一张活跃决策卡' },
        title: { type: 'string' },
        why: { type: 'string' },
        summary: { type: 'string' },
        body: { type: 'string', description: '可选，结构化纯文本/Markdown 背景说明（严禁 HTML/JS/iframe）' },
        recommendation: { type: 'string' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            required: ['label'],
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              description: { type: 'string' },
              pro: { type: 'string', description: '选择该项得到什么（取舍正面）' },
              con: { type: 'string', description: '选择该项放弃什么（取舍代价）' },
              recommended: { type: 'boolean', description: '推荐标记（仅标记不预选）' },
              default: { type: 'boolean', description: '默认/可跳过标记（仅标记不预选）' },
              as_built: { type: 'boolean', description: '现状标记（仅标记不预选）' },
              confirm_ui: { type: 'boolean', description: '仅在确认当前 UI 的唯一选项设为 true，用户亲选后才可复用' },
            },
          },
        },
        questions: {
          type: 'array',
          description: '可选多题决策表单（最多 8 题；每题强制保留行内手写兜底 allow_custom=true，严禁预选）',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              prompt: { type: 'string' },
              title: { type: 'string' },
              why: { type: 'string' },
              recommendation: { type: 'string' },
              multi_select: { type: 'boolean' },
              allow_custom: { type: 'boolean' },
              custom_placeholder: { type: 'string' },
              options: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['label'],
                  properties: {
                    id: { type: 'string' },
                    label: { type: 'string' },
                    description: { type: 'string' },
                    pro: { type: 'string' },
                    con: { type: 'string' },
                    recommended: { type: 'boolean' },
                    default: { type: 'boolean' },
                    as_built: { type: 'boolean' },
                    confirm_ui: { type: 'boolean', description: '仅限单题单选的唯一 UI 确认项' },
                  },
                },
              },
            },
          },
        },
        evidence: {
          type: 'array',
          description: '可选声明式证据引用（attachment / document / repo_image / before_after）',
          items: { type: 'object' },
        },
        risk: {
          type: 'object',
          description: '可选 7 维风险自评（blastRadius/behavior/undo/evidence/sensitivity/novelty/dependencies，每项 {level, reason<=100字}，不设总分）',
        },
      },
    },
    execute: async (args, run) => {
      if (isRetiredWorker(run)) {
        return fail('权限不足：该任务卡会话已被替换或删除，禁止调用 ask_user')
      }
      const sid = callerSessionId(run)
      const ctx = sid ? orchestrator.sessionContext?.(sid) : null
      const role = String(ctx?.role || '')
      if (role === 'reviewer') {
        return fail('权限不足：审查会话处于只读模式，禁止调用 ask_user')
      }
      const workerTodo = callerTodoOf(run)
      if (workerTodo) {
        if (workerTodo.reviewSessionId === sid) {
          return fail('权限不足：审查会话处于只读模式，禁止调用 ask_user')
        }
      } else if (!isChiefCaller(run)) {
        return fail('权限不足：未绑定话题或任务卡的会话无权调用 ask_user')
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return fail('ask_user 参数必须是对象')
      }
      const extraKeys = Object.keys(args).filter(k => !ASK_USER_ARG_KEYS.has(k))
      if (extraKeys.length) {
        return fail(`ask_user 禁止传入额外或未声明参数：${extraKeys.join(', ')}`)
      }
      const reqTodoId = args.todo_id !== undefined && args.todo_id !== null ? String(args.todo_id).trim() : ''
      const reqTopicId = args.topic_id !== undefined && args.topic_id !== null ? String(args.topic_id).trim() : ''
      if (workerTodo) {
        if (reqTodoId && reqTodoId !== workerTodo.id) {
          return fail('权限不足：任务卡会话只能针对本卡发起 ask_user')
        }
        if (reqTopicId && reqTopicId !== String(workerTodo.topicId || '')) {
          return fail('权限不足：任务卡会话无权挂起其他话题')
        }
      }
      const resolvedTodoId = workerTodo ? workerTodo.id : reqTodoId
      const resolvedTopicId = workerTodo
        ? ''
        : (reqTopicId || (!resolvedTodoId ? (orchestrator.db.getTopicBySessionId(sid)?.id || '') : ''))
      const asked = await orchestrator.askUser({
        todoId: resolvedTodoId,
        topicId: resolvedTopicId,
        cardId: typeof args.card_id === 'string' ? args.card_id.trim() : '',
        lifecycleId: typeof args.lifecycle_id === 'string' ? args.lifecycle_id.trim() : '',
        title: args.title || '需要你的决策',
        why: args.why || '',
        summary: args.summary || '',
        body: args.body || '',
        recommendation: args.recommendation || '',
        options: Array.isArray(args.options) ? args.options : [],
        questions: args.questions,
        evidence: args.evidence,
        risk: args.risk,
        caller: workerTodo ? 'worker' : 'chief',
        callerAgentId: workerTodo?.agentId || '',
        callerSessionId: sid,
      })
      return ok(asked, askReceipt(asked))
    },
  })

  // 13. confirm_plan
  register({
    name: 'confirm_plan',
    description: '确认任务卡的实施方案并转入执行阶段。',
    inputSchema: {
      type: 'object',
      required: ['todo_id'],
      properties: {
        todo_id: { type: 'string' },
        note: { type: 'string' },
      },
    },
    execute: async args => okCard(await orchestrator.confirmPlan({
      todoId: args.todo_id,
      note: args.note || '',
      caller: 'chief',
    })),
  })

  // 14. message_todo
  register({
    name: 'message_todo',
    description: '向任务卡主程发送补充指令、需求纠偏，或为未通过文本交付判定（deliverable_insufficient）的非代码卡补证据。若卡片当前正在构建中：传 interrupt=true 可立刻打断当前回合马上转向纠偏；默认 interrupt=false 会安全暂存且仅在本轮失败时接续（若本轮先顺利完工进入待处理，系统会自动作废过期暂存指令避免重复返工）。勿无事催进度。',
    inputSchema: {
      type: 'object',
      required: ['todo_id', 'message'],
      properties: {
        todo_id: { type: 'string' },
        message: { type: 'string' },
        interrupt: {
          type: 'boolean',
          description: '卡片正在构建中且需立刻打断当前回合马上纠偏时设为 true；默认 false。',
        },
      },
    },
    execute: async args => {
      const res = await orchestrator.messageTodo({
        todoId: args.todo_id,
        note: args.message,
        caller: 'chief',
        interrupt: Boolean(args.interrupt),
      })
      if (res?.supersededByCompletion) {
        return ok(res, '原构建回合已在打断落地前抢先完成，已放弃自动打断以避免重复返工；请先查看本轮最新产出再决定是否需要返工。')
      }
      if (res?.stopUnconfirmed) {
        return ok(res, `尝试打断当前构建回合但宿主未确认停止（${res.stopError || '超时'}），原回合未被覆盖；指令已安全暂存，请稍后确认运行态再决定是否重试打断。`)
      }
      if (res?.interrupted && res?.queued) {
        return ok(res, '已打断原构建回合，但当前受并发上限/前置依赖/额度暂停限制，新纠偏指令已转入排队等待派发。')
      }
      if (res?.interrupted) {
        return ok(res, '已打断当前构建回合，并立即将纠偏指令送达主程开始新回合。')
      }
      if (res?.queuedDuringActiveRun) {
        return ok(res, '该任务卡正在构建中，指令已安全暂存（未覆盖运行中回合）。若需立刻打断当前回合马上转向，请带 interrupt=true 重调；若当前回合先顺利完工，此条暂存指令将自动作废以免触发过期重复返工。')
      }
      return okCard(res)
    },
  })

  // 15. merge_build
  register({
    name: 'merge_build',
    description: '将通过门禁与独立审查的代码卡分支合入项目主分支并记录验收结果（若项目开启 autoMergeAfterReview，审查通过后内核会自动合入；deploy 卡受部署人工红线保护须人工先放行）。待合入提交还没有全量测试门禁通过记录时，内核先补跑全量，rc=0 才合入，失败则卡片转 failed 并唤醒总管。补跑较久时返回 mergePending=true，此时请结束本轮等待唤醒，勿重复调用。',
    inputSchema: {
      type: 'object',
      required: ['todo_id'],
      properties: {
        todo_id: { type: 'string' },
        commit_message: { type: 'string' },
        acceptance_results: {
          type: 'array',
          items: {
            type: 'object',
            required: ['item', 'result', 'evidence'],
            properties: {
              item: { type: 'string' },
              result: { type: 'string' },
              evidence: { type: 'string' },
            },
          },
        },
      },
    },
    execute: async (args, run) => okCard(await orchestrator.dispatchMerge({
      todoId: args.todo_id,
      commitMessage: args.commit_message || '',
      acceptanceResults: Array.isArray(args.acceptance_results) ? args.acceptance_results : [],
      caller: 'chief',
      callerSessionId: callerSessionId(run),
    })),
  })

  // 16. retry_merge
  register({
    name: 'retry_merge',
    description: '将合入失败的任务卡退回 review 等待重新合入。合入前全量测试门禁失败的卡退回后，下次合入会重跑全量。对已完成的卡只补写待同步的完工流水，保留完成状态，不再执行 Git 操作。',
    inputSchema: {
      type: 'object',
      required: ['todo_id'],
      properties: { todo_id: { type: 'string' } },
    },
    execute: async args => okCard(await orchestrator.retryMerge({ todoId: args.todo_id })),
  })

  // 17. watch_todos
  register({
    name: 'watch_todos',
    description: '将话题登记为任务卡的唯一管理话题（单卡唯一约束；接管需 take_over=true）。',
    inputSchema: {
      type: 'object',
      required: ['topic_id', 'todo_id'],
      properties: {
        topic_id: { type: 'string' },
        todo_id: { type: 'string' },
        reason: { type: 'string' },
        take_over: { type: 'boolean' },
      },
    },
    execute: async args => ok({
      watch: orchestrator.db.setTodoWatch({
        todoId: args.todo_id,
        topicId: args.topic_id,
        reason: args.reason || '',
        takeOver: Boolean(args.take_over),
      }),
    }),
  })

  // 18. cancel_build
  register({
    name: 'cancel_build',
    description: '取消任务卡正在执行或排队的构建任务，可选丢弃工作树。',
    inputSchema: {
      type: 'object',
      required: ['todo_id'],
      properties: {
        todo_id: { type: 'string' },
        discard: { type: 'boolean' },
      },
    },
    execute: async args => okCard(await orchestrator.cancelBuild({ todoId: args.todo_id, discard: Boolean(args.discard) })),
  })

  // 19. complete_todo
  register({
    name: 'complete_todo',
    description: '将调研/运维或无需代码合入的任务卡标记为完成（done）。COMPLETE_REFUSED：未合入主分支的代码卡（代码类 kind，或登记了 worktree/分支）一律拒绝，请走 merge_build 或 cancel_build。',
    inputSchema: {
      type: 'object',
      required: ['todo_id'],
      properties: {
        todo_id: { type: 'string' },
        acceptance_results: {
          type: 'array',
          items: {
            type: 'object',
            required: ['item', 'result', 'evidence'],
            properties: {
              item: { type: 'string' },
              result: { type: 'string' },
              evidence: { type: 'string' },
            },
          },
        },
      },
    },
    execute: async args => okCard(await orchestrator.completeTodo({
      todoId: args.todo_id,
      acceptanceResults: Array.isArray(args.acceptance_results) ? args.acceptance_results : [],
      caller: 'chief',
    })),
  })

  // 20. rename_topic
  register({
    name: 'rename_topic',
    description: '重命名话题标题（仅在话题尚未由用户手动命名，或用户明确要求改名并传 force=true 时允许更新）。',
    inputSchema: {
      type: 'object',
      required: ['topic_id', 'title'],
      properties: {
        topic_id: { type: 'string' },
        title: { type: 'string' },
        force: { type: 'boolean' },
      },
    },
    execute: async args => {
      const cur = orchestrator.db.getTopic(args.topic_id)
      if (!cur) return fail(`Topic not found: ${args.topic_id}`)
      const nextTitle = String(args.title || '').trim()
      if (!nextTitle) return fail('rename_topic 需要非空 title')
      if (cur.isUserNamed && !args.force) {
        return fail('该话题已由用户手动命名，默认不可覆盖（如用户明确要求改名请传 force=true）')
      }
      const topic = orchestrator.db.updateTopic(args.topic_id, {
        title: nextTitle,
        isUserNamed: Boolean(args.force && cur.isUserNamed),
      })
      orchestrator.emit?.('core.topic.updated', { topicId: topic.id, title: topic.title })
      return ok({ topic }, JSON.stringify({ topic: topicReceipt(topic) }))
    },
  })

  // 21. update_topic_brief
  register({
    name: 'update_topic_brief',
    description: `更新话题的阶段摘要（目标、进展、下一步、阻塞项与待拍板信息）。建议保持简短：goal ≤${BRIEF_SOFT_LIMITS.goal} 字、progress ≤${BRIEF_SOFT_LIMITS.progress} 字、next ≤${BRIEF_SOFT_LIMITS.next} 字；长内容用 save_document 另存。`,
    inputSchema: {
      type: 'object',
      required: ['topic_id'],
      properties: {
        topic_id: { type: 'string' },
        goal: { type: 'string' },
        progress: { type: 'string' },
        next: { type: 'string' },
        waiting_title: { type: 'string' },
        waiting_on_you: { type: 'string' },
        waiting_recommendation: { type: 'string' },
        waiting_options: { type: 'array', items: { type: 'string' } },
        blocked: { type: 'string' },
      },
    },
    execute: async args => {
      const cur = orchestrator.db.getTopic(args.topic_id)
      if (!cur) return fail(`Topic not found: ${args.topic_id}`)
      const brief = {
        ...(cur.brief || {}),
        ...(args.goal !== undefined ? { goal: args.goal } : {}),
        ...(args.progress !== undefined ? { progress: args.progress } : {}),
        ...(args.next !== undefined ? { next: args.next } : {}),
        ...(args.waiting_title !== undefined ? { waitingTitle: args.waiting_title } : {}),
        ...(args.waiting_on_you !== undefined ? { waitingOnYou: args.waiting_on_you } : {}),
        ...(args.waiting_recommendation !== undefined ? { waitingRecommendation: args.waiting_recommendation } : {}),
        ...(args.waiting_options !== undefined ? { waitingOptions: args.waiting_options } : {}),
        ...(args.blocked !== undefined ? { blocked: args.blocked } : {}),
      }
      const oversized = findOversizedBriefFields(brief)
      const topic = orchestrator.db.updateTopic(args.topic_id, { brief })
      return ok({ topic, oversized }, JSON.stringify({ topic: topicReceipt(topic), oversized }))
    },
  })

  // 22. set_topic_project
  register({
    name: 'set_topic_project',
    description: '绑定或切换话题所属项目（project_id 传空串 = 解除归属）。话题与目标项目须存在；归属未变化时不写库、不推送；变化后实时推送 core.topic.updated。返回 changed、previousProjectId 与目标项目摘要 project（名称、模式、默认分支、专属主程 / 审查官、测试命令与自动化开关），解除归属时 project 为 null。',
    inputSchema: {
      type: 'object',
      required: ['topic_id', 'project_id'],
      properties: {
        topic_id: { type: 'string' },
        project_id: { type: 'string', description: '目标项目 ID；传空串表示解除项目归属' },
        reason: { type: 'string' },
      },
    },
    execute: async args => {
      if (!String(args.topic_id ?? '').trim()) return fail('set_topic_project 需要 topic_id')
      if (args.project_id === undefined || args.project_id === null) {
        return fail('set_topic_project 需要 project_id（传空串表示解除项目归属）')
      }
      const { topic, project, changed, previousProjectId } = orchestrator.setTopicProject({
        topicId: args.topic_id,
        projectId: args.project_id,
      })
      const result = {
        topic,
        reason: args.reason || '',
        changed,
        previousProjectId,
        project: project ? topicProjectSummary(orchestrator.db, project) : null,
      }
      return ok(result, JSON.stringify({ ...result, topic: topicReceipt(topic) }))
    },
  })

  // 23. get_system_config
  register({
    name: 'get_system_config',
    description: '读取 WishRun 原生工作台全局配置、可用 harness 列表、合入安全阀/看门狗设置与团队技能账本（teamSkills）。',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    execute: async (args, run) => ok(await orchestrator.getSystemConfig({ accountId: accountOf(run) })),
  })

  // 24. configure_chief
  register({
    name: 'configure_chief',
    description: '配置工作台总管角色（原生 harness/authMode/profile/model/effort/sandbox/modelConfigs、全局章程与并发数；合入安全阀与看门狗仅可由用户在工作台设置修改）。',
    inputSchema: {
      type: 'object',
      properties: {
        chief_agent_id: { type: 'string' },
        harness: { type: 'string' },
        auth_mode: { type: 'string', enum: ['isolated', 'native', 'custom'] },
        profile: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        sandbox: { type: 'string' },
        base_url: { type: 'string' },
        custom_model: { type: 'boolean' },
        model_configs: MODEL_CONFIGS_SCHEMA,
        auto_fallback: { type: 'boolean' },
        model_cooldown_minutes: { type: 'number' },
        quota_cooldown_minutes: { type: 'number' },
        memory_enabled: { type: 'boolean' },
        charter: { type: 'string' },
        system_prompt: { type: 'string' },
        max_concurrent_builds: { type: 'number' },
        default_clone_root: { type: 'string' },
      },
    },
    execute: async args => {
      const {
        confirm_unreviewed_merge: _a,
        confirmUnreviewedMerge: _b,
        build_stall_watchdog: _c,
        buildStallWatchdog: _d,
        build_stall_warn_ms: _e,
        buildStallWarnMs: _f,
        build_stall_heal_ms: _g,
        buildStallHealMs: _h,
        build_stall_cooldown_ms: _i,
        buildStallCooldownMs: _j,
        build_stall_tool_no_progress_ms: _k,
        buildStallToolNoProgressMs: _l,
        build_stall_tool_max_ms: _m,
        buildStallToolMaxMs: _n,
        ...safeArgs
      } = args || {}
      return ok(await orchestrator.configureChief(safeArgs, { caller: 'chief' }))
    },
  })

  // 25. configure_agent
  register({
    name: 'configure_agent',
    description: '新增或更新工作台 Agent（直接配置 harness、authMode、profile、model、effort、sandbox 与备选链）。',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string' },
        name: { type: 'string' },
        role: { type: 'string' },
        role_label: { type: 'string' },
        avatar: { type: 'string' },
        description: { type: 'string' },
        harness: { type: 'string' },
        auth_mode: { type: 'string', enum: ['isolated', 'native', 'custom'] },
        profile: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        sandbox: { type: 'string' },
        approval_policy: { type: 'string' },
        base_url: { type: 'string' },
        custom_model: { type: 'boolean' },
        system_prompt: { type: 'string' },
        model_configs: MODEL_CONFIGS_SCHEMA,
        auto_fallback: { type: 'boolean' },
        model_cooldown_minutes: { type: 'number' },
        quota_cooldown_minutes: { type: 'number' },
        cross_family_review: { type: 'boolean', description: '仅审查官（role=reviewer）生效，默认开启：构建与首选审查模型同家族时优先用备选链中的异家族模型；关闭后按配置顺序用首选。显式指定的模型不受影响。' },
      },
    },
    execute: async args => {
      const agent = orchestrator.db.saveAgent({
        id: args.agent_id,
        name: args.name,
        role: args.role,
        roleLabel: args.role_label,
        avatar: args.avatar,
        description: args.description,
        harness: args.harness,
        authMode: args.auth_mode,
        profile: args.profile,
        provider: args.provider,
        model: args.model,
        effort: args.effort,
        sandbox: args.sandbox,
        approvalPolicy: args.approval_policy,
        baseUrl: args.base_url,
        customModel: args.custom_model,
        systemPrompt: args.system_prompt,
        modelConfigs: args.model_configs,
        autoFallback: args.auto_fallback,
        modelCooldownMinutes: args.model_cooldown_minutes,
        quotaCooldownMinutes: args.quota_cooldown_minutes,
        crossFamilyReview: args.cross_family_review,
      })
      return ok({ agent })
    },
  })

  // 26. delete_agent
  register({
    name: 'delete_agent',
    description: '删除指定非内置总管 Agent。',
    inputSchema: {
      type: 'object',
      required: ['agent_id'],
      properties: { agent_id: { type: 'string' } },
    },
    execute: async args => ok(orchestrator.db.deleteAgent(args.agent_id)),
  })

  // 27. release_agent_cooldown
  register({
    name: 'release_agent_cooldown',
    description: '手动解除 Agent 全部或指定 modelConfig 的故障/配额冷却期，并在暂停解除后自动恢复排队派发。',
    inputSchema: {
      type: 'object',
      required: ['agent'],
      properties: {
        agent: { type: 'string', description: 'Agent ID 或名称' },
        config_id: { type: 'string', description: '可选，只解除单个配置冷却' },
      },
    },
    execute: async (args, run) => {
      const ag = orchestrator.db.findAgentByRef(args.agent, accountOf(run))
      if (!ag) return fail(`Agent not found: ${args.agent}`)
      if (typeof orchestrator.releaseAgentCooldown === 'function') {
        const res = await orchestrator.releaseAgentCooldown({ agentId: ag.id, configId: args.config_id || '', by: 'chief' })
        return ok(res)
      }
      const cooldowns = orchestrator.db.clearConfigCooldowns(ag.id, args.config_id || '')
      return ok({ agentId: ag.id, cooldowns })
    },
  })

  // 28. configure_project
  register({
    name: 'configure_project',
    description: '更新项目配置（仓库路径、默认分支、测试门禁命令、未绑定项目的首次主程指定与审查官、自动派工/自动送审/自动返工/自动合入开关；已绑定的专属主程与部署红线仅可由用户在工作台设置修改）。',
    inputSchema: {
      type: 'object',
      required: ['project_id'],
      properties: {
        project_id: { type: 'string' },
        name: { type: 'string' },
        display_name: { type: 'string' },
        accent: { type: 'string' },
        repo_path: { type: 'string' },
        github_repo: { type: 'string' },
        default_branch: { type: 'string' },
        test_command: { type: 'string' },
        test_timeout_sec: { type: 'number', description: '本项目测试门禁超时上限（秒，30-3600；0 表示继承全局默认）' },
        owner_agent_id: { type: 'string' },
        reviewer_agent_id: { type: 'string' },
        auto_dispatch: { type: 'boolean' },
        auto_answer_routine: { type: 'boolean' },
        auto_review_after_gate: { type: 'boolean', description: 'S1 门禁通过且无红线/待拍板阻塞时自动派发独立审查（默认跟随 auto_dispatch）' },
        auto_rework_on_changes_requested: { type: 'boolean', description: '独立审查要求返工且未达上限/无待拍板时自动回传必改清单触发返工（默认跟随 auto_dispatch）' },
        auto_merge_after_review: { type: 'boolean' },
      },
    },
    execute: async args => {
      const curProj = orchestrator.db.getProject(args.project_id)
      if (!curProj) return fail(`Project not found: ${args.project_id}`)
      const checkedAgents = orchestrator.validateChiefProjectAgents({
        project: curProj,
        ownerAgentId: args.owner_agent_id,
        reviewerAgentId: args.reviewer_agent_id,
        caller: 'chief',
      })
      const project = orchestrator.db.updateProject(args.project_id, {
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.display_name !== undefined ? { displayName: args.display_name } : {}),
        ...(args.accent !== undefined ? { accent: args.accent } : {}),
        ...(args.repo_path !== undefined ? { repoPath: args.repo_path } : {}),
        ...(args.github_repo !== undefined ? { githubRepo: args.github_repo } : {}),
        ...(args.default_branch !== undefined ? { defaultBranch: args.default_branch } : {}),
        ...(args.test_command !== undefined ? { testCommand: args.test_command } : {}),
        ...(args.test_timeout_sec !== undefined ? { testTimeoutSec: args.test_timeout_sec } : {}),
        ...(checkedAgents.ownerAgentId !== undefined ? { ownerAgentId: checkedAgents.ownerAgentId } : {}),
        ...(checkedAgents.reviewerAgentId !== undefined ? { reviewerAgentId: checkedAgents.reviewerAgentId } : {}),
        ...(args.auto_dispatch !== undefined ? { autoDispatch: args.auto_dispatch } : {}),
        ...(args.auto_answer_routine !== undefined ? { autoAnswerRoutine: args.auto_answer_routine } : {}),
        ...(args.auto_review_after_gate !== undefined ? { autoReviewAfterGate: args.auto_review_after_gate } : {}),
        ...(args.auto_rework_on_changes_requested !== undefined ? { autoReworkOnChangesRequested: args.auto_rework_on_changes_requested } : {}),
        ...(args.auto_merge_after_review !== undefined ? { autoMergeAfterReview: args.auto_merge_after_review } : {}),
      })
      return ok({ project })
    },
  })

  // 29. import_github_project (#60: same parameters as the import-github-project RPC, incl. workspace mode)
  register({
    name: 'import_github_project',
    description: '新建项目：clone 克隆 GitHub 仓库（已存在同仓克隆则直接绑定）、local 绑定本地 Git 仓库、workspace 建纯文件夹项目（不使用 git，不存在则创建）。名称、默认分支、测试命令留空时自动推导。',
    inputSchema: {
      type: 'object',
      required: ['mode'],
      properties: {
        mode: { type: 'string', enum: ['local', 'clone', 'workspace'] },
        github_repo: { type: 'string', description: 'owner/repo 或 URL；clone 必填，local/workspace 可选' },
        repo_path: { type: 'string', description: 'local：仓库路径；workspace：文件夹路径（留空则建在 workspace_parent_dir 或 <数据目录>/workspaces 下）' },
        clone_parent_dir: { type: 'string' },
        workspace_parent_dir: { type: 'string' },
        name: { type: 'string' },
        display_name: { type: 'string' },
        default_branch: { type: 'string' },
        test_command: { type: 'string' },
        test_timeout_sec: { type: 'number', description: '项目测试门禁超时上限（秒，30-3600；0 表示继承全局默认）' },
        detect_test_command: { type: 'boolean', description: '测试命令留空时是否按目录内容自动探测（默认 true）' },
        description: { type: 'string' },
        owner_agent_id: { type: 'string' },
        reviewer_agent_id: { type: 'string' },
      },
    },
    execute: async (args, run) => {
      const accountId = accountOf(run) || ''
      const checkedAgents = orchestrator.validateChiefProjectAgents({
        project: null,
        accountId,
        ownerAgentId: args.owner_agent_id !== undefined ? args.owner_agent_id : undefined,
        reviewerAgentId: args.reviewer_agent_id !== undefined ? args.reviewer_agent_id : undefined,
        caller: 'chief',
      })
      return ok(await orchestrator.importGithubProject({
        accountId,
        githubRepo: args.github_repo || '',
        mode: args.mode,
        repoPath: args.repo_path || '',
        cloneParentDir: args.clone_parent_dir || '',
        workspaceParentDir: args.workspace_parent_dir || '',
        name: args.name || '',
        displayName: args.display_name || '',
        defaultBranch: args.default_branch || '',
        testCommand: args.test_command || '',
        ...(args.test_timeout_sec !== undefined ? { testTimeoutSec: args.test_timeout_sec } : {}),
        ...(args.detect_test_command !== undefined ? { detectTestCommand: Boolean(args.detect_test_command) } : {}),
        description: args.description || '',
        ownerAgentId: checkedAgents.ownerAgentId || '',
        reviewerAgentId: checkedAgents.reviewerAgentId || '',
      }))
    },
  })

  const categories = ['general', 'convention', 'pitfall', 'decision', 'preference', 'architecture']
  function memoryCaller(run) {
    const sid = callerSessionId(run)
    const card = callerTodoOf(run)
    if (card) {
      const review = card.reviewSessionId === sid
      return {
        role: review ? 'reviewer' : 'builder', agentId: review ? card.reviewerAgentId : card.agentId,
        projectId: card.projectId, todoId: card.id, topicId: card.topicId,
      }
    }
    const topic = sid && orchestrator.db.getTopicBySessionId(sid)
    if (topic) return { role: 'chief', agentId: topic.chiefAgentId, projectId: topic.projectId, topicId: topic.id }
    const ctx = sid && orchestrator.sessionContext?.(sid)
    if (ctx?.agentId && ctx.projectId && ctx.role && ctx.role !== 'chief') {
      return { ...ctx, role: ['builder', 'reviewer'].includes(ctx.role) ? ctx.role : 'custom' }
    }
    return null
  }

  const readScopes = run => knowledgeReadScopes(orchestrator, callerSessionId(run))

  // Acknowledge only this chief's own edits. Other topics and unrelated changes
  // still receive their usual deltas. Keep an uninitialized index cold.
  function syncCallerKnownMemory(topicId, memories, archivedIds = []) {
    if (!topicId) return
    const topic = orchestrator.db.getTopic(topicId)
    if (!topic?.knownMemory || typeof topic.knownMemory !== 'object') return
    const knownMemory = { ...topic.knownMemory }
    const agentId = topic.chiefAgentId || orchestrator.db.getSettings?.()?.chiefAgentId
    const remove = new Set(archivedIds)
    let changed = false
    for (const mem of memories) {
      if (!mem?.id) continue
      const visible = mem.status === 'approved' && !mem.archivedAt
        && memoryInScope(mem, { projectId: topic.projectId, agentId, accountId: topic.accountId })
      if (visible) {
        knownMemory[mem.id] = memoryContentHash(mem)
        changed = true
      } else remove.add(mem.id)
    }
    for (const id of remove) {
      if (!Object.hasOwn(knownMemory, id)) continue
      delete knownMemory[id]
      changed = true
    }
    if (changed) orchestrator.db.updateTopic(topicId, { knownMemory })
  }

  // 30. list_memories
  register({
    name: 'list_memories',
    description: '列出全局、项目或 Agent 维度的记忆条目。总管可读全部；任务卡与执行会话只返回全局、本项目和本 Agent 的记忆，其它 scope/scope_id 返回空。query 仅在可读范围内检索，相关性排序附命中片段 snippet、匹配字段 matchedFields 和来源 source。每条只给 120 字预览 preview，全文用 get_memory。默认每页 50 条，hasMore 为 true 时保留筛选条件，把 nextOffset 传给 offset 继续查。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['global', 'project', 'agent'] },
        scope_id: { type: 'string' },
        category: { type: 'string' },
        status: { type: 'string', enum: ['approved', 'active', 'pending', 'rejected', 'archived'] },
        ...knowledgeQuery,
        limit: { type: 'integer', minimum: 1, maximum: MAX_MEMORY_LIST_LIMIT, default: DEFAULT_MEMORY_LIST_LIMIT },
        offset: { type: 'integer', minimum: 0, default: 0, description: '上一页返回的 nextOffset' },
      },
    },
    execute: async (args, run) => {
      const limit = args.limit ?? DEFAULT_MEMORY_LIST_LIMIT
      const offset = args.offset ?? 0
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MEMORY_LIST_LIMIT) return fail(`limit 必须是 1 至 ${MAX_MEMORY_LIST_LIMIT} 的整数`)
      if (!Number.isInteger(offset) || offset < 0) return fail('offset 必须是不小于 0 的整数')
      const memories = orchestrator.db.listMemories({
        scope: args.scope || '',
        scopeId: args.scope_id || '',
        category: args.category || '',
        status: args.status === 'archived' ? '' : args.status || '',
        archived: args.status === 'archived' ? 'only' : 'exclude',
        query: '',
        accountId: accountOf(run),
      })
      // The caller's filters only narrow the result. They never widen the read scope.
      // Ranked results have no key to resume from, so pages are counted, as in the list-memories RPC.
      const { rows, total } = queryKnowledge(memories, {
        type: 'memory', query: args.query, ranking: args.ranking, limit, offset,
        readScope: readScopes(run).memoryReadScope, getTodoNumber: orchestrator.db.getTodoNumber,
      })
      const next = offset + rows.length
      const page = { total, returned: rows.length, hasMore: next < total, nextOffset: next < total ? next : null }
      return ok({ memories: rows, ...page }, JSON.stringify({ ...page, memories: rows.map(memoryPreview) }))
    },
  })

  // 31. get_memory
  register({
    name: 'get_memory',
    description: '按 memory_id 读取完整记忆正文。任务卡与执行会话只能读取全局、本项目和本 Agent 的记忆，范围外按不存在处理。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      required: ['memory_id'],
      properties: { memory_id: { type: 'string' } },
    },
    execute: async (args, run) => {
      const mem = orchestrator.db.getMemory(args.memory_id)
      const readScope = readScopes(run).memoryReadScope
      // Out of scope answers exactly like a missing id, so ids cannot be probed.
      return mem && (!readScope || memoryInScope(mem, readScope))
        ? ok({ memory: mem })
        : fail(`Memory not found: ${args.memory_id}`)
    },
  })

  // 32. manage_memory
  register({
    name: 'manage_memory',
    description: '新增、编辑、审批（approve/reject）、归档/恢复（archive/restore）、合并（merge）、查看历史（history）、撤销（undo）或软删除（delete 等同归档）；持本轮 memory_token 的主程写入限定本卡 project/agent 作用域并自动标为 pending。',
    workerAllowed: true,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'approve', 'reject', 'archive', 'restore', 'merge', 'history', 'undo', 'delete'] },
        memory_id: { type: 'string' },
        memory_token: { type: 'string' },
        reason: { type: 'string' },
        scope: { type: 'string', enum: ['global', 'project', 'agent'] },
        scope_id: { type: 'string' },
        category: { type: 'string' },
        title: { type: 'string' },
        content: { type: 'string' },
        source_ids: { type: 'array', items: { type: 'string' } },
        keep_id: { type: 'string' },
        history_id: { type: 'string' },
        limit: { type: 'number' },
        force: { type: 'boolean' },
      },
    },
    execute: async (args, run) => {
      const action = String(args.action || (args.memory_id ? 'update' : 'create')).toLowerCase()
      const rawMemoryToken = String(args.memory_token || '').trim()
      const tokenCtx = rawMemoryToken ? orchestrator.db.resolveMemoryToken(rawMemoryToken) : null
      if (rawMemoryToken && !tokenCtx) {
        return fail('记忆令牌无效或已过期，操作被拒绝')
      }
      const bound = memoryCaller(run)
      if (!bound && (!tokenCtx || callerSessionId(run))) return fail('权限不足：未绑定的会话不可管理记忆')
      if (bound && tokenCtx && (bound.todoId !== tokenCtx.todoId || bound.agentId !== tokenCtx.agentId
          || bound.projectId !== tokenCtx.projectId)) return fail('权限不足：记忆令牌与会话不匹配')
      const caller = bound || { ...tokenCtx, role: 'builder' }
      const isWorkerWrite = caller.role !== 'chief'
      const callerTopic = isWorkerWrite ? null : orchestrator.db.getTopic(caller.topicId)
      const audit = {
        actor: caller.agentId || caller.role,
        actorKind: isWorkerWrite ? 'worker' : 'chief',
        authorRole: caller.role,
        source: caller.todoId || caller.topicId || '',
        reason: String(args.reason || ''),
      }
      if (isWorkerWrite && action === 'create' && (!categories.includes(args.category || 'general') || args.type !== undefined || args.memory_id)) {
        return fail('权限不足：不能写入提示词或未知类型记忆')
      }
      if (isWorkerWrite && action !== 'create') {
        return fail(`权限不足：任务卡会话/记忆令牌仅允许 create 待审记忆，禁止执行 ${action}`)
      }
      if (action === 'history') {
        return ok({
          history: orchestrator.db.listMemoryHistory({
            memoryId: args.memory_id || '',
            limit: args.limit || 30,
            accountId: accountOf(run),
          }),
          revision: orchestrator.db.getMemoryRevision(),
        })
      }
      if (action === 'undo') {
        if (!args.history_id) return fail('undo 操作需要 history_id')
        return ok(orchestrator.db.undoMemoryHistory(args.history_id, audit))
      }
      if (action === 'archive' || action === 'delete' || action === 'restore') {
        if (!args.memory_id) return fail(`${action} 操作需要 memory_id`)
        const mem = orchestrator.db.setMemoryArchived(args.memory_id, action !== 'restore', audit)
        syncCallerKnownMemory(callerTopic?.id, [mem])
        return ok({ memory: mem })
      }
      if (action === 'merge') {
        const sourceIds = Array.isArray(args.source_ids) ? args.source_ids : []
        const result = orchestrator.db.mergeMemories({
          sourceIds,
          keepId: args.keep_id || '',
          title: args.title || '',
          content: args.content || '',
          category: args.category || '',
          ...audit,
          reason: audit.reason || 'chief-merge',
        })
        syncCallerKnownMemory(callerTopic?.id, [result.kept], result.archivedIds)
        return ok(result)
      }
      if (action === 'approve' || action === 'reject') {
        if (!args.memory_id) return fail(`${action} 操作需要 memory_id`)
        const mem = orchestrator.db.saveMemory({
          id: args.memory_id,
          status: action === 'approve' ? 'approved' : 'rejected',
          reviewNote: args.reason || '',
        }, audit)
        syncCallerKnownMemory(callerTopic?.id, [mem])
        return ok({ memory: mem })
      }
      if (action === 'update') {
        if (!args.memory_id) return fail('update 操作需要 memory_id')
        if (!orchestrator.db.getMemory(args.memory_id)) {
          return fail(`Memory not found: ${args.memory_id}`)
        }
      }
      let scope = String(args.scope || '').trim()
      let scopeId = String(args.scope_id || '').trim()
      if (isWorkerWrite) {
        const boundProjectId = String(caller.projectId || '').trim()
        const boundAgentId = String(caller.agentId || '').trim()
        if (!scope) scope = boundProjectId ? 'project' : 'agent'
        if (scope === 'global') {
          return fail('权限不足：任务卡主程只能写入本项目（project）或自身角色（agent）记忆，禁止写入 global')
        }
        if (scope === 'project') {
          if (!boundProjectId) return fail('权限不足：当前任务卡未绑定项目，无法写入 project 记忆')
          if (scopeId && scopeId !== boundProjectId) {
            return fail(`权限不足：任务卡主程只能写入所属项目 ${boundProjectId} 的记忆`)
          }
          scopeId = boundProjectId
        } else if (scope === 'agent') {
          if (!boundAgentId) return fail('权限不足：当前任务卡未绑定 Agent，无法写入 agent 记忆')
          if (scopeId && scopeId !== boundAgentId) {
            return fail(`权限不足：任务卡主程只能写入自身角色 ${boundAgentId} 的记忆`)
          }
          scopeId = boundAgentId
        } else {
          return fail(`不支持的记忆作用域：${scope}`)
        }
      } else {
        const existing = action === 'update' && args.memory_id ? orchestrator.db.getMemory(args.memory_id) : null
        scope = scope || existing?.scope || (callerTopic?.projectId ? 'project' : 'global')
        scopeId = scopeId || (scope === existing?.scope ? existing?.scopeId : '') || (scope === 'project' ? (callerTopic?.projectId || '') : '')
        const accountId = accountOf(run)
        if (scope === 'global' && accountId !== undefined) scopeId = accountId
      }
      if (action === 'create' && (isWorkerWrite || !args.force)) {
        let userTurnText = ''
        if (callerTopic?.id) {
          const recent = orchestrator.db.topicHistory(callerTopic.id, '', 30)
          for (let i = recent.length - 1; i >= 0; i--) {
            if (recent[i].role === 'user' && !recent[i].meta?.automatedWake) {
              userTurnText = String(recent[i].content || '')
              break
            }
          }
        }
        const guard = orchestrator.db.checkMemoryReaddGuard({
          scope,
          scopeId,
          title: args.title || '',
          content: args.content || '',
          userTurnText,
        })
        if (guard.blocked) {
          return fail(guard.reason)
        }
      }
      const existing = action === 'update' && args.memory_id ? orchestrator.db.getMemory(args.memory_id) : null
      const result = orchestrator.db.saveMemoryWithFeedback({
        id: action === 'update' ? args.memory_id : undefined,
        scope,
        scopeId,
        category: args.category || existing?.category || 'general',
        title: args.title,
        content: args.content,
        status: isWorkerWrite ? 'pending' : (existing ? existing.status : 'approved'),
        sourceTodoId: caller.todoId || '',
        sourceTopicId: caller.topicId || '',
        authorAgentId: caller.agentId || '',
        reviewNote: existing ? existing.reviewNote : (args.reason || ''),
      }, audit)
      syncCallerKnownMemory(callerTopic?.id, [result.memory])
      return ok(result)
    },
  })

  // 33. propose_memory
  register({
    name: 'propose_memory',
    description: '新增经验。本项目直接生效，全局一律待审。所属项目和作者从当前会话确定。不可修改、审核或提交提示词。',
    workerAllowed: true,
    inputSchema: {
      type: 'object', required: ['title', 'content'], additionalProperties: false,
      properties: {
        scope: { type: 'string', enum: ['project', 'global'] }, scope_id: { type: 'string' },
        category: { type: 'string', enum: categories }, title: { type: 'string' }, content: { type: 'string' },
      },
    },
    execute: async (args, run) => {
      const caller = memoryCaller(run)
      if (!caller?.agentId || caller.role === 'chief') return fail('仅限已绑定的执行会话提议记忆')
      if (Object.keys(args).some(k => !['scope', 'scope_id', 'category', 'title', 'content'].includes(k))) {
        return fail('权限不足：仅允许新增，不可指定作者、状态、提示词或修改已有记忆')
      }
      const scope = args.scope || 'project'
      const scopeId = scope === 'project' ? caller.projectId : accountOf(run) || ''
      const category = args.category || 'general'
      if (!categories.includes(category)) return fail('禁止提议提示词或未知类型记忆')
      if (!['project', 'global'].includes(scope) || (args.scope_id && args.scope_id !== scopeId)
          || (scope === 'project' && !orchestrator.db.getProject(scopeId))) return fail('权限不足：禁止跨项目写入记忆')
      const input = { scope, scopeId, category, title: args.title, content: args.content }
      const guard = orchestrator.db.checkMemoryReaddGuard(input)
      if (guard.blocked) return fail(guard.reason)
      return ok(orchestrator.db.saveMemoryWithFeedback({
        ...input, status: scope === 'global' ? 'pending' : 'approved',
        authorAgentId: caller.agentId, sourceTodoId: caller.todoId || '', sourceTopicId: caller.topicId || '',
      }, { actor: caller.agentId, actorKind: caller.role, source: caller.todoId || caller.sessionId }))
    },
  })

  // 34. curate_memories
  register({
    name: 'curate_memories',
    description: '仅总管。批量合并同作用域生效记忆并归档来源，可单独归档。先执行指定合并，再按 exact 合并完全相同的条目，最后执行指定归档。返回新增、合并、归档统计与 ID，三项均为零时 digest 为 null。',
    inputSchema: {
      type: 'object',
      properties: {
        exact: { type: 'boolean' },
        archive_ids: { type: 'array', items: { type: 'string' } },
        merges: { type: 'array', items: {
          type: 'object', required: ['source_ids'],
          properties: {
            source_ids: { type: 'array', items: { type: 'string' } },
            keep_id: { type: 'string', description: '原样保留的条目 ID，省略时须提供合并后的标题和正文' },
            title: { type: 'string' }, content: { type: 'string' }, category: { type: 'string' },
          },
        } },
      },
    },
    execute: async (args, run) => {
      const caller = memoryCaller(run)
      if (caller?.role !== 'chief') return fail('仅总管会话可以整理记忆')
      const { digest } = orchestrator.db.curateMemories({
        accountId: accountOf(run),
        exact: args.exact === true, archiveIds: args.archive_ids,
        merges: (args.merges || []).map(m => ({
          sourceIds: m.source_ids, keepId: m.keep_id, title: m.title, content: m.content, category: m.category,
        })),
      }, { actor: caller.agentId || 'chief', actorKind: 'chief', source: caller.topicId })
      if (digest) {
        const kept = [...new Set(digest.merged.ids)].map(id => orchestrator.db.getMemory(id))
        syncCallerKnownMemory(caller.topicId, kept, digest.archived.ids)
      }
      return ok({ digest })
    },
  })

  // 35. list_schedules
  register({
    name: 'list_schedules',
    description: '列出定时调度规则，可按 project_id 或 todo_id 过滤。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        todo_id: { type: 'string' },
      },
    },
    execute: async (args, run, scope) => {
      const schedules = orchestrator.db.listSchedules({
        projectId: scope?.projectId || args.project_id || '',
        todoId: args.todo_id || '',
        accountId: accountOf(run),
      })
      if (!scope) return ok({ schedules })
      // A topic may have moved since scheduling, and runs can predate a change of target.
      const topics = orchestrator.db.getTopicsByIds(schedules.flatMap(s => [
        s.topicId, s.targetTopicId, ...s.recentRuns.filter(r => r.target === 'topic').map(r => r.targetId),
      ]))
      const visibleTopics = new Set(topics.filter(t => t.projectId === scope.projectId).map(t => t.id))
      const visible = (target, id) => target === 'topic' ? visibleTopics.has(id) : todoInProject(id, scope.projectId)
      return ok({
        schedules: schedules.filter(s => visible(s.target, s.target === 'topic' ? s.topicId : s.todoId)).map(s => ({
          ...s,
          ...(s.targetTopicId && !visibleTopics.has(s.targetTopicId) ? { targetTopicId: '', targetTopicName: '', targetTopicArchived: false } : {}),
          recentRuns: s.recentRuns.filter(r => visible(r.target, r.targetId)),
        })),
      })
    },
  })

  // 36. create_schedule
  // target defaults to 'card', so calls that only pass todo_id behave exactly as before. Topic existence / archived
  // checks and the project-owner agent guard stay in orchestrator.saveSchedule.
  register({
    name: 'create_schedule',
    description: '创建定时调度规则（hourly/daily/weekly/once，支持 IANA 时区）。target=card（默认）到点启动 todo_id 任务卡的构建；target=topic 到点给 topic_id 话题发定时推进消息（话题须存在且未归档）。',
    inputSchema: {
      type: 'object',
      required: ['frequency'],
      properties: {
        target: { type: 'string', enum: ['card', 'topic'], description: '调度目标，默认 card；card 时必须传 todo_id，topic 时必须传 topic_id' },
        todo_id: { type: 'string', description: 'target=card（默认）时必填' },
        topic_id: { type: 'string', description: 'target=topic 时必填（未归档话题）' },
        frequency: { type: 'string', enum: ['hourly', 'daily', 'weekly', 'once'] },
        hour: { type: 'number' },
        minute: { type: 'number' },
        weekday: { type: 'number' },
        run_at: { type: 'string' },
        timezone: { type: 'string' },
        agent_id: { type: 'string', description: '可选（仅 card），留空自动使用任务卡/项目专属主程；遵守项目专属归属约束' },
        allow_agent_override: { type: 'boolean' },
        override_reason: { type: 'string' },
        retry_after: { type: 'string', description: "额度/限流失败后的重试策略：''（不重试，默认）、'quota-recovered'（额度恢复后）或 'HH:mm'" },
        note: { type: 'string' },
      },
    },
    execute: async args => {
      const target = scheduleTargetArg(args.target) || 'card'
      if (target === 'topic' && !String(args.topic_id || '').trim()) throw new Error('create_schedule：target=topic 时必须传 topic_id')
      if (target === 'card' && !String(args.todo_id || '').trim()) throw new Error('create_schedule：target=card（默认）时必须传 todo_id')
      return ok({
        schedule: orchestrator.saveSchedule({
          target,
          todoId: target === 'card' ? args.todo_id : '',
          topicId: target === 'topic' ? args.topic_id : '',
          frequency: args.frequency,
          hour: args.hour,
          minute: args.minute,
          weekday: args.weekday,
          runAtIso: args.run_at || '',
          timezone: args.timezone,
          agentId: target === 'card' ? (args.agent_id || '') : '',
          allowAgentOverride: Boolean(args.allow_agent_override),
          overrideReason: String(args.override_reason || ''),
          ...(args.retry_after !== undefined && args.retry_after !== null ? { retryAfter: args.retry_after } : {}),
          note: args.note || '',
        }, { caller: 'chief' }),
      })
    },
  })

  // 37. update_schedule
  // target / topic_id / todo_id / retry_after are forwarded only when passed, so an omitted field keeps its stored
  // value. Re-binding to another topic or card goes through the same saveSchedule checks as create.
  register({
    name: 'update_schedule',
    description: '更新或启停已存在的定时调度规则；可传 target + topic_id / todo_id 把规则改绑到其他话题或任务卡（话题须未归档），只覆写显式传入的字段。',
    inputSchema: {
      type: 'object',
      required: ['schedule_id'],
      properties: {
        schedule_id: { type: 'string' },
        target: { type: 'string', enum: ['card', 'topic'], description: '可选，改调度目标类型；改成 topic 要同时传 topic_id，改成 card 要同时传 todo_id' },
        topic_id: { type: 'string', description: '可选，改绑到该话题（未归档）；规则目标须为 topic' },
        todo_id: { type: 'string', description: '可选，改绑到该任务卡；规则目标须为 card' },
        frequency: { type: 'string', enum: ['hourly', 'daily', 'weekly', 'once'] },
        hour: { type: 'number' },
        minute: { type: 'number' },
        weekday: { type: 'number' },
        run_at: { type: 'string' },
        timezone: { type: 'string' },
        agent_id: { type: 'string' },
        allow_agent_override: { type: 'boolean' },
        override_reason: { type: 'string' },
        retry_after: { type: 'string', description: "''（不重试）、'quota-recovered' 或 'HH:mm'" },
        enabled: { type: 'boolean' },
        note: { type: 'string' },
      },
    },
    execute: async args => {
      const existing = orchestrator.db.getSchedule(args.schedule_id)
      if (!existing) throw new Error(`update_schedule：定时规则不存在：${String(args.schedule_id || '').slice(0, 80)}`)
      const explicitTarget = scheduleTargetArg(args.target)
      const target = explicitTarget || existing.target || 'card'
      const hasTopicId = args.topic_id !== undefined && args.topic_id !== null
      const hasTodoId = args.todo_id !== undefined && args.todo_id !== null
      if (target === 'topic' && hasTodoId) throw new Error('update_schedule：话题定时（target=topic）不能传 todo_id；改绑任务卡请同时传 target=card')
      if (target === 'card' && hasTopicId) throw new Error('update_schedule：任务卡定时（target=card）不能传 topic_id；改绑话题请同时传 target=topic')
      if (target !== existing.target) {
        if (target === 'topic' && !String(args.topic_id || '').trim()) throw new Error('update_schedule：把规则改成话题定时（target=topic）时必须同时传 topic_id')
        if (target === 'card' && !String(args.todo_id || '').trim()) throw new Error('update_schedule：把规则改成任务卡定时（target=card）时必须同时传 todo_id')
      }
      const patch = {}
      if (explicitTarget) patch.target = explicitTarget
      if (hasTopicId) patch.topicId = args.topic_id
      if (hasTodoId) patch.todoId = args.todo_id
      if (args.retry_after !== undefined && args.retry_after !== null) patch.retryAfter = args.retry_after
      return ok({
        schedule: orchestrator.saveSchedule({
          id: args.schedule_id,
          ...patch,
          frequency: args.frequency,
          hour: args.hour,
          minute: args.minute,
          weekday: args.weekday,
          runAtIso: args.run_at,
          timezone: args.timezone,
          // A topic rule carries no executor agent: switching a card rule to a topic clears it unless passed.
          agentId: target === 'topic' && existing.target !== 'topic' && args.agent_id === undefined ? '' : args.agent_id,
          allowAgentOverride: Boolean(args.allow_agent_override),
          overrideReason: String(args.override_reason || ''),
          enabled: args.enabled,
          note: args.note,
        }, { caller: 'chief' }),
      })
    },
  })

  // 38. delete_schedule
  register({
    name: 'delete_schedule',
    description: '删除指定定时调度规则。',
    inputSchema: {
      type: 'object',
      required: ['schedule_id'],
      properties: { schedule_id: { type: 'string' } },
    },
    execute: async args => ok(orchestrator.db.deleteSchedule(args.schedule_id)),
  })

  // 39. save_document (#73): long content goes into a Markdown document; the reply only cites it.
  register({
    name: 'save_document',
    description: `将长报告、逐行证据、完整测试输出或方案保存为 Markdown 文档。话题执行会话只传 title 和 content，自动保存为当前话题的 kind=artifact；其他会话新建时固定 kind=report。正文上限 ${MAX_DOCUMENT_CONTENT_CHARS} 字符。建议关联 todo_id（收口报告必传），默认从任务卡带出 project_id 和 topic_id。同卡标题以「${COMPLETION_REPORT_SUFFIX}」结尾的报告无需传 document_id，自动更新最近修改的交付报告，避免重复新建。成功后把返回的 reference 原样贴进回复。`,
    workerAllowed: true,
    inputSchema: {
      type: 'object',
      required: ['title', 'content'],
      properties: {
        title: { type: 'string', description: '文档标题' },
        content: { type: 'string', description: 'Markdown 正文' },
        document_id: { type: 'string', description: '可选，更新已有文档时传入' },
        project_id: { type: 'string', description: '可选，传 todo_id 时默认取该卡所属项目' },
        topic_id: { type: 'string', description: '可选，传 todo_id 时默认取该卡所属话题' },
        todo_id: { type: 'string', description: '可选，默认取调用方所在任务卡' },
        tags: { type: 'array', items: { type: 'string' } },
      },
    },
    execute: async (args, run) => {
      let title = String(args.title ?? '').trim()
      const content = String(args.content ?? '')
      if (!title) return fail('save_document 需要非空 title')
      if (!content.trim()) return fail('save_document 需要非空 content')
      if (content.length > MAX_DOCUMENT_CONTENT_CHARS) {
        return fail(`文档正文 ${content.length} 字符超过上限 ${MAX_DOCUMENT_CONTENT_CHARS}，请拆成多篇`)
      }
      const db = orchestrator.db
      let existing = args.document_id ? db.getDocument(args.document_id) : null
      if (args.document_id && !existing) return fail(`Document not found: ${args.document_id}`)
      const sid = callerSessionId(run)
      const executor = sid && orchestrator.sessionContext?.(sid)?.role === 'executor'
      const callerTopic = executor ? db.getExecutorTopic(sid) : sid ? db.getTopicBySessionId(sid) : null
      const callerTodo = sid ? db.getTodoBySessionId(sid) : null
      if (callerTodo && existing && existing.meta?.authorSessionId !== sid && existing.todoId !== callerTodo.id) {
        return fail('权限不足：任务卡会话只能更新本卡或本会话创建的文档')
      }
      const projectId = String(args.project_id || '').trim()
      const topicId = String(args.topic_id || '').trim()
      const todoId = String(args.todo_id || '').trim()
      if (executor && (!callerTopic || projectId || todoId || (topicId && topicId !== callerTopic.id)
        || (existing && (existing.kind !== 'artifact' || existing.meta?.authorSessionId !== sid
          || existing.topicId !== callerTopic.id || existing.todoId || existing.projectId)))) {
        return fail('权限不足：只能保存本执行会话的产物')
      }
      if (callerTodo) {
        if (todoId && todoId !== callerTodo.id) {
          return fail('权限不足：任务卡会话不能将文档关联到其他任务卡')
        }
        if (topicId && topicId !== String(callerTodo.topicId || '')) {
          return fail('权限不足：任务卡会话不能将文档关联到其他话题')
        }
        if (projectId && projectId !== String(callerTodo.projectId || '')) {
          return fail('权限不足：任务卡会话不能将文档关联到其他项目')
        }
      }
      if (projectId && !db.getProject(projectId)) return fail(`Project not found: ${projectId}`)
      if (topicId && !db.getTopic(topicId)) return fail(`Topic not found: ${topicId}`)
      const linkedTodo = todoId ? db.getTodo(todoId) : null
      if (todoId && !linkedTodo) return fail(`Todo not found: ${todoId}`)
      // Match both titles so an ordinary document on this card never replaces its report.
      if (todoId && title.endsWith(COMPLETION_REPORT_SUFFIX)) {
        existing ??= db.getLatestTodoReport(todoId, COMPLETION_REPORT_SUFFIX)
        // Preserve the lookup suffix when the card title already fills the document title budget.
        if (title.length > MAX_TITLE_CHARS) {
          title = clampText(title, MAX_TITLE_CHARS - COMPLETION_REPORT_SUFFIX.length) + COMPLETION_REPORT_SUFFIX
        }
      }
      const tags = Array.isArray(args.tags)
        ? [...new Set(args.tags.map(t => clampText(String(t || '').trim(), MAX_TAG_CHARS)).filter(Boolean))].slice(0, MAX_TAGS)
        : undefined
      // A Chief can report on a card outside the calling topic. Keep an unbound card's topic empty.
      const defaults = linkedTodo || existing || {
        projectId: executor ? '' : callerTopic?.projectId || callerTodo?.projectId || '',
        topicId: callerTopic?.id || '',
      }
      const scope = {
        projectId: projectId || defaults.projectId,
        topicId: topicId || defaults.topicId,
        todoId: todoId || (existing?.todoId ?? callerTodo?.id ?? ''),
      }
      const storedContent = orchestrator.materializeMarkdown
        ? orchestrator.materializeMarkdown(content, scope.projectId || '', 'document', scope.todoId, executor ? scope.topicId : '')
        : content
      const doc = db.saveDocument({
        id: existing?.id,
        title,
        content: storedContent,
        kind: existing?.kind || (executor ? 'artifact' : 'report'),
        ...scope,
        meta: {
          ...(existing?.meta || {}),
          ...(tags ? { tags } : {}),
          source: 'save_document',
          ...(existing ? {} : { authorSessionId: sid }),
        },
      })
      if (doc?.todoId) {
        const linked = db.getTodo(doc.todoId)
        if (linked && linked.phase === 'review' && orchestrator.syncTodoDeliveryCard) {
          try {
            await orchestrator.syncTodoDeliveryCard(doc.todoId, { trigger: 'document_saved' })
          } catch {}
        } else if (linked && linked.phase === 'confirm' && orchestrator.syncTodoPlanCard && db.findActiveCard({ todoId: doc.todoId, kind: 'plan' })) {
          try {
            await orchestrator.syncTodoPlanCard(doc.todoId, { trigger: 'document_saved' })
          } catch {}
        }
      }
      const charCount = countReplyChars(doc.content)
      const url = documentUrl(doc.id)
      if (!executor && !callerTodo && callerTopic?.id) {
        syncCallerKnownDocuments(callerTopic.id, [doc])
      }
      return ok({
        id: doc.id,
        title: doc.title,
        url,
        charCount,
        updated: Boolean(existing),
        projectId: doc.projectId,
        topicId: doc.topicId,
        todoId: doc.todoId,
        reference: documentReference({ id: doc.id, title: doc.title, charCount }),
      })
    },
  })

  // Acknowledge only this chief's own save_document writes to avoid redundant self-echo deltas.
  function syncCallerKnownDocuments(topicId, docs = []) {
    if (!topicId) return
    const topic = orchestrator.db.getTopic(topicId)
    if (!topic?.knownDocuments || typeof topic.knownDocuments !== 'object') return
    const knownDocuments = { ...topic.knownDocuments }
    let changed = false
    for (const doc of docs) {
      if (!doc?.id) continue
      if (documentInInjectionScope(doc, { projectId: topic.projectId, topicId: topic.id, chief: true })) {
        knownDocuments[doc.id] = documentIndexHash(doc)
        changed = true
      }
    }
    if (changed) orchestrator.db.updateTopic(topicId, { knownDocuments })
  }

  // 40. list_documents (#154): scoped read-only catalog of knowledge-base documents (summaries only, no full body).
  register({
    name: 'list_documents',
    description: '列出知识库文档目录摘要（不含全文），可按 project_id、topic_id、todo_id、kind、query 过滤。总管可读全部；任务卡构建/审查会话仅返回本卡所属项目与本卡关联的文档，执行会话仅返回本话题产物，未绑定或未识别会话返回空。过滤参数只能缩小范围、不能跨项目读取。query 在可读范围内检索，相关性排序附命中片段 snippet、匹配字段 matchedFields 和来源 source。读取全文请调用 get_document。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        topic_id: { type: 'string' },
        todo_id: { type: 'string' },
        kind: { type: 'string', description: '可选，如 report / plan / artifact / note' },
        ...knowledgeQuery,
        limit: { type: 'integer', minimum: 1, maximum: MAX_TODO_LIST_LIMIT, default: DEFAULT_TODO_LIST_LIMIT },
      },
    },
    execute: async (args, run) => {
      let limit = args.limit ?? DEFAULT_TODO_LIST_LIMIT
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TODO_LIST_LIMIT) {
        return fail(`limit 必须是 1 至 ${MAX_TODO_LIST_LIMIT} 的整数`)
      }
      const readScope = readScopes(run).documentReadScope
      if (readScope?.role === 'none') {
        return ok({ documents: [], total: 0, truncated: false })
      }
      const { documents: visible, total } = orchestrator.db.listDocumentsPage({
        projectId: String(args.project_id || '').trim(),
        topicId: String(args.topic_id || '').trim(),
        todoId: String(args.todo_id || '').trim(),
        kind: String(args.kind || '').trim(),
        query: args.query, ranking: args.ranking, limit, accountId: accountOf(run),
      }, readScope)
      const mapped = visible.map(doc => ({
        id: doc.id,
        title: doc.title,
        kind: doc.kind,
        projectId: doc.projectId,
        topicId: doc.topicId,
        todoId: doc.todoId,
        url: documentUrl(doc.id),
        charCount: doc.charCount,
        summary: doc.summary,
        ...(doc.matchedFields && { snippet: doc.snippet, matchedFields: doc.matchedFields, source: doc.source }),
        tags: Array.isArray(doc.meta?.tags) ? doc.meta.tags : [],
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
      }))
      let take = mapped.length
      for (;;) {
        const page = mapped.slice(0, take)
        const data = { documents: page, total, truncated: page.length < total }
        const content = JSON.stringify(data)
        if (Buffer.byteLength(content) <= SNAPSHOT_BUDGET || take <= 1) return ok(data, content)
        take = Math.floor(take / 2)
      }
    },
  })

  // 41. get_document (#154): scoped read-only full document retrieval (out-of-scope answers like missing id).
  register({
    name: 'get_document',
    description: '按 document_id 读取知识库文档全文。总管可读全部；任务卡构建/审查会话仅可读本卡所属项目与本卡关联的文档，执行会话仅可读本话题产物，范围外或已删除均按不存在处理。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      required: ['document_id'],
      properties: {
        document_id: { type: 'string' },
      },
    },
    execute: async (args, run) => {
      const id = String(args.document_id || '').trim()
      if (!id) return fail('get_document 需要非空 document_id')
      const readScope = readScopes(run).documentReadScope
      const doc = orchestrator.db.getDocument(id, readScope)
      // Out of scope answers identically to a missing id so document ids cannot be probed across projects.
      if (!doc || (readScope && !documentInReadScope(doc, readScope, { adhocProjectId: orchestrator.db.adhocProjectId(readScope.projectId) }))) {
        return fail(`Document not found: ${id}`)
      }
      return ok({
        document: {
          ...doc,
          url: documentUrl(doc.id),
          charCount: countReplyChars(doc.content),
        },
      })
    },
  })

  // Whose topics the calling session may read (mirrors #140 memoryReadScope & #154 documentReadScope).
  // `readOnly` grants no visibility: retired, unbound, or unidentified callers fail closed (see nothing).
  function topicReadScope(run) {
    if (isRetiredWorker(run)) return { role: 'none' }
    const sid = callerSessionId(run)
    const card = callerTodoOf(run)
    if (card) {
      return { role: 'card', projectId: card.projectId || '', todoId: card.id, topicId: card.topicId || '' }
    }
    const ctx = sid ? orchestrator.sessionContext?.(sid) : null
    const role = String(ctx?.role || '')
    if (role === 'executor') {
      const execTopic = sid ? orchestrator.db.getExecutorTopic(sid) : null
      const agentId = String(ctx?.agentId || '').trim()
      return execTopic?.id && agentId
        ? { role: 'executor', topicId: execTopic.id, projectId: execTopic.projectId || '', agentId }
        : { role: 'none' }
    }
    if (role === 'builder' || role === 'reviewer') return { role: 'none' }
    if (role && role !== 'chief') {
      return ctx.projectId
        ? { role: 'project', projectId: ctx.projectId, sessionRole: role }
        : { role: 'none' }
    }
    if (role === 'chief' || (sid && orchestrator.db.getTopicBySessionId(sid))) return null
    return { role: 'none' }
  }

  function topicInReadScope(topic, scope) {
    if (!topic || !topic.id) return false
    if (!scope) return true
    if (scope.role === 'none') return false
    if (scope.role === 'executor') {
      return Boolean(scope.topicId) && topic.id === scope.topicId
    }
    const adhocId = orchestrator.db.adhocProjectId(scope.projectId)
    if (scope.role === 'card') {
      if (scope.topicId && topic.id === scope.topicId) return true
      return Boolean(scope.projectId && scope.projectId !== adhocId) && topic.projectId === scope.projectId
    }
    if (scope.role === 'project') {
      return Boolean(scope.projectId && scope.projectId !== adhocId) && topic.projectId === scope.projectId
    }
    return false
  }

  function sanitizeTopicMessageMeta(rawMeta) {
    if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return {}
    const out = {}
    for (const key of SAFE_TOPIC_META_KEYS) {
      if (rawMeta[key] !== undefined) out[key] = rawMeta[key]
    }
    if (Array.isArray(rawMeta.attachments) && rawMeta.attachments.length) {
      out.attachments = rawMeta.attachments.map(a => ({
        id: String(a?.id || ''),
        originalName: String(a?.originalName || ''),
        mime: String(a?.mime || ''),
        size: Number(a?.size || 0),
        ...(a?.width ? { width: Number(a.width) } : {}),
        ...(a?.height ? { height: Number(a.height) } : {}),
        url: String(a?.url || ''),
      }))
    }
    if (rawMeta.provisionalTitle && typeof rawMeta.provisionalTitle === 'object') {
      out.provisionalTitle = {
        previous: String(rawMeta.provisionalTitle.previous || ''),
        generated: String(rawMeta.provisionalTitle.generated || ''),
      }
    }
    return out
  }

  function parseTopicMessagesCursor(raw) {
    const str = String(raw ?? '').trim()
    if (!str) return null
    const m = /^(?:(before|after):)?([1-9]\d*)$/.exec(str)
    if (!m) return { error: 'cursor 格式无效，应为正整数或 before:<seq> / after:<seq>' }
    const seq = Number(m[2])
    if (!Number.isSafeInteger(seq) || seq < 1) return { error: 'cursor 序号超出有效范围' }
    return { direction: m[1] || 'before', seq }
  }

  // 42. get_topic_messages (#191): scoped read-only full topic message retrieval with seq pagination & byte cap.
  register({
    name: 'get_topic_messages',
    description: '按顺序读取话题的完整原始消息（不做 300 字截断），支持 limit（默认 50、上限 200）与 before_seq / after_seq / cursor 翻页。hasMore 为 true 时传 nextBeforeSeq（或 cursor=nextCursor）读取更早消息。总管可读全部话题（不含执行者私聊）；任务卡构建/审查会话仅可读本卡所属话题及本卡绑定项目的非执行者消息，执行会话仅可读本话题下自身执行记录，范围外或未识别身份按不存在处理。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      required: ['topic_id'],
      properties: {
        topic_id: { type: 'string', description: '话题 ID' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_TOPIC_MESSAGES_LIMIT, default: DEFAULT_TOPIC_MESSAGES_LIMIT, description: '单次最多返回条数（默认 50，上限 200）' },
        before_seq: { type: 'integer', minimum: 1, description: '翻页参数：仅返回 seq 小于该值的更早消息（可传上次返回的 nextBeforeSeq）' },
        after_seq: { type: 'integer', minimum: 1, description: '翻页参数：仅返回 seq 大于该值的较新消息（与 before_seq 互斥）' },
        cursor: { type: 'string', description: '上一页返回的 nextCursor（before:<seq> / after:<seq> 或纯数字 seq；与 before_seq / after_seq 互斥）' },
      },
    },
    execute: async (args, run) => {
      const topicId = String(args.topic_id || '').trim()
      if (!topicId) return fail('get_topic_messages 需要非空 topic_id')
      const limit = args.limit ?? DEFAULT_TOPIC_MESSAGES_LIMIT
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TOPIC_MESSAGES_LIMIT) {
        return fail(`limit 必须是 1 至 ${MAX_TOPIC_MESSAGES_LIMIT} 的整数`)
      }
      const hasBefore = args.before_seq !== undefined && args.before_seq !== null
      const hasAfter = args.after_seq !== undefined && args.after_seq !== null
      const hasCursor = args.cursor !== undefined && args.cursor !== null && String(args.cursor).trim() !== ''
      if (hasBefore && hasAfter) return fail('before_seq 与 after_seq 不能同时传入')
      if (hasCursor && (hasBefore || hasAfter)) return fail('cursor 不能与 before_seq / after_seq 同时传入')
      let beforeSeq = 0
      let afterSeq = 0
      if (hasBefore) {
        if (!Number.isInteger(args.before_seq) || args.before_seq < 1) return fail('before_seq 必须是大于等于 1 的整数')
        beforeSeq = args.before_seq
      } else if (hasAfter) {
        if (!Number.isInteger(args.after_seq) || args.after_seq < 1) return fail('after_seq 必须是大于等于 1 的整数')
        afterSeq = args.after_seq
      } else if (hasCursor) {
        const parsedCursor = parseTopicMessagesCursor(args.cursor)
        if (parsedCursor?.error) return fail(parsedCursor.error)
        if (parsedCursor?.direction === 'after') afterSeq = parsedCursor.seq
        else if (parsedCursor) beforeSeq = parsedCursor.seq
      }
      const topic = orchestrator.db.getTopic(topicId)
      const readScope = topicReadScope(run)
      // Out of scope answers identically to a missing topic so topic IDs cannot be probed across projects.
      if (!topic || (readScope && !topicInReadScope(topic, readScope))) {
        return fail(`Topic not found: ${topicId}`)
      }
      const forward = afterSeq > 0
      const page = orchestrator.db.listTopicMessagesPage(topic.id, {
        limit,
        beforeSeq,
        afterSeq,
        executorAgentId: readScope?.role === 'executor' ? readScope.agentId : '',
      })
      let items = page.messages.map(m => ({
        seq: m.seq,
        id: m.id,
        role: m.role,
        content: m.content,
        createdAt: m.createdAt,
        ...(m.runId ? { runId: m.runId } : {}),
        meta: sanitizeTopicMessageMeta(m.meta),
      }))
      let hasMore = Boolean(page.hasMore)
      const buildPayload = list => {
        const firstSeq = list.length ? list[0].seq : null
        const lastSeq = list.length ? list[list.length - 1].seq : null
        const nextBeforeSeq = !forward && hasMore && firstSeq !== null ? firstSeq : null
        const nextAfterSeq = forward && hasMore && lastSeq !== null ? lastSeq : null
        const nextCursor = nextBeforeSeq !== null
          ? `before:${nextBeforeSeq}`
          : (nextAfterSeq !== null ? `after:${nextAfterSeq}` : '')
        return {
          topicId: topic.id,
          topicTitle: topic.title,
          projectId: topic.projectId,
          messages: list,
          total: page.total,
          hasMore,
          nextBeforeSeq,
          nextAfterSeq,
          nextCursor,
        }
      }
      for (;;) {
        const data = buildPayload(items)
        const content = JSON.stringify(data)
        if (Buffer.byteLength(content) <= TOPIC_MESSAGES_BUDGET || items.length <= 1) {
          return ok(data, content)
        }
        const keep = Math.max(1, Math.floor(items.length / 2))
        items = forward ? items.slice(0, keep) : items.slice(items.length - keep)
        hasMore = true
      }
    },
  })

  // 43. delete_todo (#192): Chief-only safe card deletion reusing orchestrator.deleteTodoSafely.
  register({
    name: 'delete_todo',
    description: '仅总管。安全删除指定任务卡（与看板删除共用同一安全链路）：若卡正在运行或排队会先安全停止（无需先调 cancel_build），再清理本内核 worktreesRoot 下的隔离工作树（外部工作树原样保留；分支仅在已合入时删除，未合入分支保留），并单事务级联清理队列、订阅、定时、唤醒日志、待审记忆与孤立附件，同时保留已存文档、已审记忆、用量与完工流水（解除卡片关联）并从下游卡 depends_on 移除以解锁队列。正在合入主分支的卡或引擎未确认停止时会拒绝删除并保留卡片与工作树。',
    inputSchema: {
      type: 'object',
      required: ['todo_id'],
      properties: {
        todo_id: { type: 'string', description: '待删除的任务卡 ID（如 td-xxxx，勿传 #编号）' },
        reason: { type: 'string', description: '可选，删除原因说明（用于返回记录及运行中卡的停止说明）' },
      },
    },
    execute: async (args, run) => {
      if (!isChiefCaller(run)) {
        return fail('权限不足：仅总管会话可调用 delete_todo')
      }
      if (typeof args.todo_id !== 'string' || !args.todo_id.trim()) {
        return fail('delete_todo 需要非空 todo_id')
      }
      if (args.reason !== undefined && args.reason !== null && typeof args.reason !== 'string') {
        return fail('reason 必须是字符串')
      }
      const todoId = args.todo_id.trim()
      const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
      const existing = orchestrator.db?.getTodo?.(todoId) || null
      const res = await orchestrator.deleteTodoSafely({ todoId, ...(reason ? { reason } : {}) })
      const wt = res?.worktrees || {}
      return ok({
        id: res?.todoId || existing?.id || todoId,
        todoId: res?.todoId || existing?.id || todoId,
        number: res?.number ?? existing?.number ?? null,
        title: res?.title ?? existing?.title ?? '',
        deleted: Boolean(res?.deleted),
        ...(reason ? { reason } : {}),
        cascade: res?.cascade || {},
        detached: res?.detached || {},
        attachments: res?.attachments || { removed: [], kept: [], failed: [] },
        stopped: Array.isArray(res?.stopped) ? res.stopped : [],
        worktrees: {
          removed: Array.isArray(wt.removed)
            ? wt.removed.map(({ todoId: id, branch, branchDeleted }) => ({
              todoId: id,
              branch: branch || '',
              branchDeleted: Boolean(branchDeleted),
            }))
            : [],
          skipped: Array.isArray(wt.skipped)
            ? wt.skipped.map(({ todoId: id, reason: skipReason }) => ({
              todoId: id,
              reason: skipReason || '',
            }))
            : [],
          keptBranches: Array.isArray(wt.keptBranches) ? wt.keptBranches : [],
          failed: Array.isArray(wt.failed)
            ? wt.failed.map(({ todoId: id, error }) => ({
              todoId: id,
              error: error || '',
            }))
            : [],
        },
        ...(res?.workspaceDir ? { workspaceRetained: true } : {}),
      })
    },
  })

  // Who may report on a card (update_todo_progress, write_todos): the session building it, about that card only.
  // `field` is the one argument the tool takes besides todo_id.
  function reportingCard(args, run, { tool, field, what }) {
    const refuse = message => ({ refusal: fail(message) })
    const sid = callerSessionId(run)
    if (!sid || sid !== sid.trim()) return refuse(`权限不足：仅限已绑定的任务卡执行会话可调用 ${tool}`)
    if (isRetiredWorker(run)) return refuse(`权限不足：该任务卡会话已被替换或删除，禁止调用写工具 ${tool}`)
    const role = String(orchestrator.sessionContext?.(sid)?.role || '')
    if (role === 'reviewer') return refuse(`权限不足：审查会话处于只读模式，禁止更新任务卡${what}`)
    if (role === 'executor') return refuse('执行会话仅可写入本话题产物')
    const todo = callerTodoOf(run)
    if (role === 'chief' || (!todo && orchestrator.db?.getTopicBySessionId?.(sid))) {
      return refuse(`权限不足：${tool} 仅限任务卡执行会话调用；总管请使用 update_topic_brief 维护话题简报`)
    }
    if (!todo) return refuse(`权限不足：仅限已绑定的任务卡执行会话可调用 ${tool}`)
    if (todo.reviewSessionId === sid) return refuse(`权限不足：审查会话处于只读模式，禁止更新任务卡${what}`)
    if (todo.sessionId !== sid) return refuse('权限不足：当前会话不是该任务卡的执行会话')
    const extraKeys = Object.keys(args || {}).filter(key => key !== field && key !== 'todo_id')
    if (extraKeys.length) {
      return refuse(`权限不足：${tool} 仅允许更新当前任务卡的 ${field} 字段，禁止传入额外字段：${extraKeys.join(', ')}`)
    }
    const { todo_id: todoId } = args
    if (todoId !== undefined && todoId !== null && todoId !== '') {
      if (typeof todoId !== 'string') return refuse('todo_id 必须是字符串')
      if (todoId.trim() !== todo.id) return refuse(`权限不足：任务卡执行会话只能更新本卡${what}，禁止跨卡写入`)
    }
    if (todo.phase !== 'building') return refuse(`当前任务卡处于 ${todo.phase} 阶段，仅在 building 执行中允许更新${what}`)
    return { todo }
  }

  // 44. update_todo_progress (#235): builder-only controlled progress write for the caller's own active card.
  register({
    name: 'update_todo_progress',
    description: `仅限正在执行的任务卡构建会话调用。更新当前任务卡的简短执行进展（上限 ${MAX_TODO_PROGRESS_CHARS} 字，超出自动截断，自动脱敏凭据），实时同步至总管与看板；仅可写入本卡 progress 字段，不可修改话题简报、阶段、依赖、验收或其他卡片；审查会话/只读角色/总管不可调用。请在长任务关键阶段切换时低频调用，长报告请用 save_document。`,
    workerAllowed: true,
    inputSchema: {
      type: 'object',
      required: ['progress'],
      additionalProperties: false,
      properties: {
        progress: {
          type: 'string',
          description: `一句话当前阶段进展说明（上限 ${MAX_TODO_PROGRESS_CHARS} 字，勿含凭据、勿写长报告）`,
        },
        todo_id: {
          type: 'string',
          description: '可选；如传入必须与当前会话所属任务卡 ID 完全一致，留空自动作用于本卡',
        },
      },
    },
    execute: async (args, run) => {
      const { todo: callerTodo, refusal } = reportingCard(args, run, { tool: 'update_todo_progress', field: 'progress', what: '进展' })
      if (refusal) return refusal
      const res = orchestrator.updateTodoProgress({
        todoId: callerTodo.id,
        progress: args.progress,
      })
      return ok({
        ...res,
        ...(res.truncated ? { hint: `进展已截断至 ${res.maxChars} 字；仅写简短阶段说明，长报告请用 save_document。` } : {}),
      })
    },
  })

  // #248 (OPT-1 Slice 1): caller read scope for declarative cards & delivery snapshots (fail-closed).
  function cardReadScope(run) {
    if (isRetiredWorker(run)) return { role: 'none' }
    const sid = callerSessionId(run)
    const cardTodo = callerTodoOf(run)
    if (cardTodo) {
      return { role: 'card', todoId: cardTodo.id, projectId: cardTodo.projectId || '', topicId: cardTodo.topicId || '' }
    }
    const ctx = sid ? orchestrator.sessionContext?.(sid) : null
    const role = String(ctx?.role || '')
    if (role === 'executor') {
      const execTopic = sid ? orchestrator.db.getExecutorTopic(sid) : null
      return execTopic?.id ? { role: 'executor', topicId: execTopic.id } : { role: 'none' }
    }
    if (role === 'builder' || role === 'reviewer') return { role: 'none' }
    if (role === 'chief' || (sid && orchestrator.db.getTopicBySessionId(sid))) return null
    return { role: 'none' }
  }

  function cardInReadScope(card, scope) {
    if (!card || !card.id) return false
    if (!scope) return true
    if (scope.role === 'none') return false
    if (scope.role === 'executor') {
      return Boolean(scope.topicId) && card.topicId === scope.topicId && !card.todoId
    }
    if (scope.role === 'card') {
      return Boolean(scope.todoId) && card.todoId === scope.todoId
    }
    return false
  }

  // 45. list_cards (#248): scoped read-only listing of declarative decision/delivery/plan/note cards.
  register({
    name: 'list_cards',
    description: '只读列出声明式卡片（decision / delivery / plan / note），默认返回 open 与 put_aside，可按 project_id / topic_id / todo_id / kind / status / include_closed 过滤。已归档的卡默认不返回也不计入 counts；include_archived=true 时一并返回，只有已处理的卡会归档，须同时传 include_closed 或 status。每张卡只返回标题、摘要及题目、选项、证据的数量，详情用 get_card。总管可读全部；任务卡会话仅可读本卡卡片；执行会话仅可读本话题卡片；未识别或已退役会话返回空。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        topic_id: { type: 'string' },
        todo_id: { type: 'string' },
        kind: { type: 'string', enum: [...CARD_KINDS] },
        status: { type: 'string', enum: [...CARD_STATUSES] },
        include_closed: { type: 'boolean' },
        include_archived: { type: 'boolean', default: false },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
        cursor: { type: 'string' },
      },
    },
    execute: async (args, run) => {
      const readScope = cardReadScope(run)
      if (readScope?.role === 'none') {
        return ok({ ok: true, cards: [], counts: { open: 0, putAside: 0, resolved: 0, declined: 0, total: 0 }, hasMore: false, nextCursor: '' })
      }
      let projectId = String(args.project_id || '').trim()
      let topicId = String(args.topic_id || '').trim()
      let todoId = String(args.todo_id || '').trim()
      if (readScope?.role === 'card') {
        if (todoId && todoId !== readScope.todoId) {
          return ok({ ok: true, cards: [], counts: { open: 0, putAside: 0, resolved: 0, declined: 0, total: 0 }, hasMore: false, nextCursor: '' })
        }
        todoId = readScope.todoId
        projectId = ''
        topicId = ''
      } else if (readScope?.role === 'executor') {
        if (topicId && topicId !== readScope.topicId) {
          return ok({ ok: true, cards: [], counts: { open: 0, putAside: 0, resolved: 0, declined: 0, total: 0 }, hasMore: false, nextCursor: '' })
        }
        topicId = readScope.topicId
        todoId = ''
      }
      const res = orchestrator.listCards({
        projectId,
        topicId,
        todoId,
        kind: String(args.kind || '').trim(),
        status: String(args.status || '').trim(),
        includeClosed: Boolean(args.include_closed),
        includeArchived: Boolean(args.include_archived),
        limit: args.limit ?? 50,
        cursor: String(args.cursor || '').trim(),
        accountId: accountOf(run),
      })
      const visible = readScope ? res.cards.filter(c => cardInReadScope(c, readScope)) : res.cards
      return ok({ ...res, cards: visible }, JSON.stringify({
        ...res, cards: visible.map(cardSummary),
        ...(visible.length ? { omitted: '未返回正文、题目、选项与证据明细，用 get_card 查看' } : {}),
      }))
    },
  })

  // 46. get_card (#248): scoped read-only single declarative card lookup.
  register({
    name: 'get_card',
    description: '只读按 card_id 读取单张声明式卡片详情（含不可变 lifecycle_id、当前 offer_id、多题/取舍、证据引用、风险自评、宿主事实快照及可选审计观测记录）。范围外或已删除均按不存在处理。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      required: ['card_id'],
      properties: {
        card_id: { type: 'string' },
        include_observations: { type: 'boolean' },
        include_live_facts: { type: 'boolean' },
      },
    },
    execute: async (args, run) => {
      const cardId = String(args.card_id || '').trim()
      if (!cardId) return fail('get_card 需要非空 card_id')
      const readScope = cardReadScope(run)
      const raw = orchestrator.db.getCard(cardId)
      if (!raw || (readScope && !cardInReadScope(raw, readScope))) {
        return fail(`Card not found: ${cardId}`)
      }
      return ok(await orchestrator.getCard({
        cardId,
        includeObservations: Boolean(args.include_observations),
        includeLiveFacts: Boolean(args.include_live_facts),
      }))
    },
  })

  // 47. create_card (#248): Chief-only declarative card creation / revision (no HTML/JS/iframe, no forged facts).
  register({
    name: 'create_card',
    description: '仅总管。创建或原地修订一张纯声明式卡片（decision / delivery / plan / note，严禁 HTML/JS/iframe 与预选选项）。创建任意待拍板卡片（decision / plan / delivery）时须确保 evidence 挂载流程图、对照图或 before/after 对比图等图形化解释（图是主体、文字只做结论与图注）。delivery / plan 卡的宿主权威事实快照（facts）由内核从真实数据库与 Git 自动填充，禁止调用方传入或伪造 facts。人类用户拍板/暂搁/拒绝仅经工作台 RPC 执行，Agent 不可代拍板。',
    inputSchema: {
      type: 'object',
      required: ['title'],
      additionalProperties: false,
      properties: {
        card_id: { type: 'string', description: '可选，原地修订既有活跃卡片（保留 lifecycle_id、轮换 offer_id）' },
        lifecycle_id: { type: 'string' },
        kind: { type: 'string', enum: [...CARD_KINDS], default: 'decision' },
        project_id: { type: 'string' },
        topic_id: { type: 'string' },
        todo_id: { type: 'string' },
        title: { type: 'string' },
        summary: { type: 'string' },
        why: { type: 'string' },
        body: { type: 'string' },
        recommendation: { type: 'string' },
        options: { type: 'array', items: { type: 'object' } },
        questions: { type: 'array', items: { type: 'object' } },
        evidence: { type: 'array', items: { type: 'object' } },
        risk: { type: 'object' },
        actions: { type: 'array', items: { type: 'object' } },
        after_steps: { type: 'array', items: { type: 'string' } },
        reason: { type: 'string' },
      },
    },
    execute: async (args, run) => {
      if (!isChiefCaller(run)) {
        return fail('权限不足：仅总管会话可调用 create_card')
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return fail('create_card 参数必须是对象')
      }
      const extraKeys = Object.keys(args).filter(k => !CREATE_CARD_ARG_KEYS.has(k))
      if (extraKeys.length) {
        return fail(`create_card 禁止传入额外或未声明参数：${extraKeys.join(', ')}`)
      }
      const sid = callerSessionId(run)
      const reqTodoId = typeof args.todo_id === 'string' ? args.todo_id.trim() : ''
      const reqTopicId = typeof args.topic_id === 'string' ? args.topic_id.trim() : ''
      const reqProjectId = typeof args.project_id === 'string' ? args.project_id.trim() : ''
      const resolvedTopicId = reqTopicId || (!reqTodoId && !reqProjectId ? (orchestrator.db.getTopicBySessionId(sid)?.id || '') : '')
      return ok(await orchestrator.createCard({
        cardId: typeof args.card_id === 'string' ? args.card_id.trim() : '',
        lifecycleId: typeof args.lifecycle_id === 'string' ? args.lifecycle_id.trim() : '',
        kind: args.kind || 'decision',
        projectId: reqProjectId,
        topicId: resolvedTopicId,
        todoId: reqTodoId,
        title: args.title || '',
        summary: args.summary || '',
        why: args.why || '',
        body: args.body || '',
        recommendation: args.recommendation || '',
        options: args.options,
        questions: args.questions,
        evidence: args.evidence,
        risk: args.risk,
        actions: args.actions,
        afterSteps: args.after_steps,
        reason: args.reason || '',
        caller: 'chief',
        callerSessionId: sid,
      }))
    },
  })

  // 48. get_delivery_snapshot (#248): read-only host-authoritative delivery facts aggregation.
  register({
    name: 'get_delivery_snapshot',
    description: '只读聚合接口：为任务卡返回宿主权威事实快照（门禁 rc/耗时/范围、独立审查 verdict 与 reviewSha、总与剥离生成文件后的增删行、基准漂移、经宿主核验的图片/文档证据引用——含自动发现的本卡 worktree evidence/k<N>-* 图片——与确定性 snapshotOfferId）。全部数据直接取自内核真实记录，拒绝调用方伪造参数。testGate.scope=affected 表示审查前只跑了受影响的测试，合入前仍须全量通过，selectionStrategy=wide 或 non-render 时渲染测试只跑了一部分；testGate.testFiles 写明实跑（executed）和沿用同一输入通过记录（cacheHits）的测试文件数；partial 表示执行的是选测或预览命令，不算全量。deliveryState.readyToMerge、blockingReasons 与合入守卫出自同一判定，按用户点击合入计算，原因见 mergeCheck；uiConfirmPending 为 true 时只有用户能合入。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        todo_id: { type: 'string', description: '单卡模式：目标任务卡 ID（任务卡执行/审查会话仅可读本卡）' },
        project_id: { type: 'string', description: '列表模式（仅总管）：按项目过滤待确认/交付任务卡' },
        topic_id: { type: 'string', description: '列表模式（仅总管）：按话题过滤' },
        include_completed: { type: 'boolean', description: '列表模式是否包含已完成（done）任务卡' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
      },
    },
    execute: async (args, run) => {
      const extraKeys = Object.keys(args || {}).filter(k => !DELIVERY_SNAPSHOT_ARG_KEYS.has(k))
      if (extraKeys.length) {
        return fail(`get_delivery_snapshot 仅接受只读查询参数，禁止传入额外或伪造字段：${extraKeys.join(', ')}`)
      }
      const readScope = cardReadScope(run)
      if (readScope?.role === 'none' || readScope?.role === 'executor') {
        return fail('权限不足：当前会话无权读取任务卡交付快照')
      }
      let todoId = String(args.todo_id || '').trim()
      if (readScope?.role === 'card') {
        if (todoId && todoId !== readScope.todoId) {
          return fail('权限不足：任务卡会话仅可读取本卡交付快照')
        }
        todoId = readScope.todoId
      }
      return ok(await orchestrator.getDeliverySnapshot({
        todoId,
        projectId: readScope ? '' : String(args.project_id || '').trim(),
        topicId: readScope ? '' : String(args.topic_id || '').trim(),
        includeCompleted: Boolean(args.include_completed),
        limit: args.limit,
        accountId: accountOf(run),
      }))
    },
  })

  let artifactService = null
  const artifacts = () => (artifactService ??= createArtifactService({ db: orchestrator.db, dataDir: orchestrator.dataDir }))

  // Where the calling session works, what its artifacts are linked to, and which existing artifacts it may continue.
  // Null when the session may not publish.
  function artifactPublisher(run) {
    const { db } = orchestrator
    const sid = callerSessionId(run)
    const scopes = readScopes(run)
    if (!sid || scopes.retired || scopes.review) return null
    if (scopes.card) {
      const { card } = scopes
      const project = db.getProject(card.projectId)
      return {
        root: deliverableBaseDir(card, project) || card.worktreePath || project?.repoPath || '',
        origin: { projectId: card.projectId, topicId: card.topicId, todoId: card.id, agentId: card.agentId, sessionId: sid },
        owns: artifact => artifact.todoId === card.id,
      }
    }
    if (scopes.role === 'executor') {
      const topic = db.getExecutorTopic(sid)
      const agentId = orchestrator.sessionContext(sid).agentId || ''
      return topic && {
        root: topicWorkspace(orchestrator.workspaceDir, topic.id),
        origin: { projectId: '', topicId: topic.id, todoId: '', agentId, sessionId: sid },
        owns: artifact => !artifact.projectId && !artifact.todoId && artifact.topicId === topic.id && artifact.agentId === agentId,
      }
    }
    if (!isChiefCaller(run) || !scopes.topic) return null
    const { topic } = scopes
    const project = topic.projectId ? db.getProject(topic.projectId) : null
    return {
      root: project?.repoPath || orchestrator.workspaceDir,
      origin: { projectId: topic.projectId, topicId: topic.id, todoId: '', agentId: topic.chiefAgentId, sessionId: sid },
      owns: artifact => (topic.projectId ? artifact.projectId === topic.projectId : !artifact.projectId && artifact.topicId === topic.id),
    }
  }

  const artifactVersionInfo = v => ({
    version: v.version, title: v.title, fileCount: v.fileCount, totalBytes: v.totalBytes, archiveBytes: v.archiveBytes,
    topicId: v.topicId, todoId: v.todoId, agentId: v.agentId, createdAt: v.createdAt,
  })

  function readableArtifact(args, run) {
    const id = String(args.artifact_id || '').trim()
    const artifact = ARTIFACT_ID_RE.test(id) ? artifacts().get(id) : null
    const scope = readScopes(run).documentReadScope
    // Same rules as documents. Out of scope answers like a missing id.
    return artifact && documentInReadScope({ ...artifact, kind: 'artifact' }, scope, { adhocProjectId: orchestrator.db.adhocProjectId(scope?.projectId) })
      ? artifact : null
  }

  // 49. publish_artifact (#359): copy a self-contained static site into the kernel as a new immutable version.
  register({
    name: 'publish_artifact',
    description: `把工作目录里的一个静态网页目录发布为可交互产物，用户在知识库「产物中心」预览、切换版本和下载 ZIP。目录根下必须有 index.html，脚本、样式、图片和数据都要放在目录内并用相对路径引用，不支持 CDN 外链。React 等项目请先自行构建，再发布构建结果。只能发布当前会话工作目录内的目录，最多 ${ARTIFACT_LIMITS.maxFiles} 个文件、共 ${ARTIFACT_LIMITS.maxBytes / 1024 / 1024} MiB，拒绝符号链接和凭据文件，自动跳过 .git 与 node_modules。传 artifact_id 时为已有产物追加新版本，旧版本保留不变。任务卡只能更新本卡的产物。`,
    workerAllowed: true,
    inputSchema: {
      type: 'object',
      required: ['dir', 'title'],
      additionalProperties: false,
      properties: {
        dir: { type: 'string', description: '要发布的目录，相对会话工作目录或绝对路径，例如 dist' },
        title: { type: 'string', description: `产物标题，最多 ${MAX_TITLE_CHARS} 字` },
        artifact_id: { type: 'string', description: '可选，为这个已有产物发布新版本' },
      },
    },
    execute: async (args, run) => {
      const publisher = artifactPublisher(run)
      if (!publisher) return fail('权限不足：仅任务卡执行会话、话题执行会话和总管可发布产物')
      const title = String(args.title ?? '').trim()
      if (!title) return fail('publish_artifact 需要非空 title')
      const artifactId = String(args.artifact_id || '').trim()
      if (artifactId) {
        const existing = readableArtifact({ artifact_id: artifactId }, run)
        if (!existing) return fail(`Artifact not found: ${artifactId}`)
        if (!publisher.owns(existing)) return fail('权限不足：只能为本卡或本话题的产物发布新版本')
      }
      const published = await artifacts().publish({
        ...publisher.origin, artifactId, title: clampText(title, MAX_TITLE_CHARS),
        sourceDir: resolveSourceDir(publisher.root, args.dir), signal: run.signal,
      })
      const { version } = published
      orchestrator.emit('core.artifact.published', {
        artifactId: published.id, version: version.version, projectId: published.projectId, topicId: published.topicId, todoId: published.todoId,
      })
      const { token, expiresAt } = createPreviewSigner({ dataDir: orchestrator.dataDir }).sign(published.id, version.version)
      return ok({
        artifactId: published.id, version: version.version, title: version.title,
        fileCount: version.fileCount, totalBytes: version.totalBytes, archiveBytes: version.archiveBytes,
        previewUrl: previewUrls(published.id, token).viewUrl, previewExpiresAt: expiresAt,
        hint: '预览地址 1 小时内有效。过期后可在知识库「产物中心」重新打开。',
      })
    },
  })

  // 50. list_artifacts (#359)
  register({
    name: 'list_artifacts',
    description: '列出已发布的可交互产物及其版本，按更新时间倒序，可按 project_id、topic_id、todo_id 过滤。可见范围与知识库文档相同：总管可读全部，任务卡会话读本项目和本卡，话题执行会话只读本话题。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        topic_id: { type: 'string' },
        todo_id: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_TODO_LIST_LIMIT, default: DEFAULT_TODO_LIST_LIMIT },
      },
    },
    execute: async (args, run) => {
      const limit = args.limit ?? DEFAULT_TODO_LIST_LIMIT
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TODO_LIST_LIMIT) {
        return fail(`limit 必须是 1 至 ${MAX_TODO_LIST_LIMIT} 的整数`)
      }
      const scope = readScopes(run).documentReadScope
      if (scope?.role === 'none') return ok({ artifacts: [], total: 0 })
      const { artifacts: found, total } = artifacts().list({
        projectId: String(args.project_id || '').trim(), topicId: String(args.topic_id || '').trim(),
        todoId: String(args.todo_id || '').trim(), limit, accountId: accountOf(run),
      }, scope)
      return ok({
        artifacts: found.map(({ sessionId, versions, ...artifact }) => ({ ...artifact, versions: versions.map(artifactVersionInfo) })),
        total,
      })
    },
  })

  // 51. read_artifact (#359)
  register({
    name: 'read_artifact',
    description: '读取一个已发布产物的版本信息和文件清单，默认最新版本。传 path 时另返回该文本文件的前 64 KiB，便于核对发布内容。可见范围与 list_artifacts 相同，范围外按不存在处理。',
    readOnly: true,
    inputSchema: {
      type: 'object',
      required: ['artifact_id'],
      properties: {
        artifact_id: { type: 'string' },
        version: { type: 'integer', minimum: 1, description: '可选，默认最新版本' },
        path: { type: 'string', description: '可选，清单中的文件路径，例如 index.html' },
      },
    },
    execute: async (args, run) => {
      const artifact = readableArtifact(args, run)
      if (!artifact) return fail(`Artifact not found: ${String(args.artifact_id || '')}`)
      const versions = artifacts().versions(artifact.id)
      const current = args.version === undefined ? versions[0] : versions.find(v => v.version === args.version)
      if (!current) return fail(`产物没有版本 ${args.version}`)
      const files = artifacts().files(artifact.id, current.version)
      const path = String(args.path || '').trim()
      const file = path ? await artifacts().readText(artifact.id, current.version, path) : null
      if (path && !file) return fail(`版本 ${current.version} 没有文件：${path}`)
      const { sessionId, ...info } = artifact
      return ok({
        ...info, current: artifactVersionInfo(current), versions: versions.map(v => v.version),
        files: files.slice(0, MAX_ARTIFACT_FILES_LISTED), filesTruncated: files.length > MAX_ARTIFACT_FILES_LISTED,
        ...(file ? { file } : {}),
      })
    },
  })

  // 52. write_todos (#364): the build session's plan, replaced as a whole and kept on the card for its lifetime.
  register({
    name: 'write_todos',
    description: `仅限正在执行的任务卡构建会话调用。维护本卡的结构化待办清单，每次传入完整的最新清单并整份替换，空数组表示清空。任务有多个步骤时先建计划再动手，每推进一步或完成一项就立即更新；同一时刻最多 1 项 in_progress，结果确认有效后才标 completed，收尾时把所有完成项标为 completed。最多 ${MAX_AGENT_TODOS} 项，每项只含 content（1–${MAX_AGENT_TODO_CHARS} 字，自动脱敏凭据）和 status（只能是 ${AGENT_TODO_STATUSES.join(' / ')}）。状态无效、content 为空或超长、含未知字段、超过 ${MAX_AGENT_TODOS} 项或有 2 项及以上 in_progress 时整份拒绝，不写入。清单会保存到任务结束后，并把当前进行中的步骤同步为本卡一句话进展。`,
    workerAllowed: true,
    inputSchema: {
      type: 'object',
      required: ['todos'],
      additionalProperties: false,
      properties: {
        todos: {
          type: 'array',
          minItems: 0,
          maxItems: MAX_AGENT_TODOS,
          description: '当前完整的待办清单，按执行顺序排列；空数组表示清空',
          items: {
            type: 'object',
            required: ['content', 'status'],
            additionalProperties: false,
            properties: {
              content: { type: 'string', minLength: 1, maxLength: MAX_AGENT_TODO_CHARS, description: '这一步要做什么（勿含凭据）' },
              status: {
                type: 'string',
                enum: [...AGENT_TODO_STATUSES],
                description: 'pending 待执行，in_progress 正在进行（最多 1 项），completed 已完成且结果确认有效',
              },
            },
          },
        },
        todo_id: {
          type: 'string',
          description: '可选；如传入必须与当前会话所属任务卡 ID 完全一致，留空自动作用于本卡',
        },
      },
    },
    execute: async (args, run) => {
      const { todo, refusal } = reportingCard(args, run, { tool: 'write_todos', field: 'todos', what: '待办清单' })
      if (refusal) return refusal
      const { todoId, agentTodos: todos, progress } = orchestrator.updateAgentTodos({ todoId: todo.id, todos: args.todos })
      const summary = summarizeAgentTodos(todos)
      return ok(
        { ok: true, todos, state: { todos }, summary },
        `${JSON.stringify({ ok: true, todoId, todos, progress, summary })}\n\n${WRITE_TODOS_REMINDER}`,
      )
    },
  })

  // 53. wait_for_external (#429): the kernel watches the condition, the topic of the calling Chief is woken once.
  const waitReceipt = ({ detail, params, ...wait }) => ({
    waitId: wait.id, kind: wait.kind, ...params, dedupeKey: wait.dedupeKey, state: wait.state,
    deadline: `${formatShanghaiMinute(wait.deadlineAt)}（北京时间）`,
    ...(wait.note ? { note: wait.note } : {}),
    ...(wait.todoId ? { todoId: wait.todoId } : {}),
    ...(detail.checkedAt ? {
      lastCheck: {
        at: `${formatShanghaiMinute(detail.checkedAt)}（北京时间）`, total: detail.total, passed: detail.passed,
        skipped: detail.skipped, pending: detail.pendingCount, failed: detail.failedCount,
      },
    } : {}),
    ...(detail.error ? { lastError: detail.error } : {}),
  })
  const waitForExternalSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: [...EXTERNAL_WAIT_ACTIONS], default: 'arm', description: 'arm 新建等待，cancel 取消本话题的一条等待，list 列出本话题未结束的等待' },
      kind: { type: 'string', enum: [...EXTERNAL_WAIT_KINDS], default: 'github_ci' },
      repo: { type: 'string', description: 'owner/repo，默认取本话题所属项目的 GitHub 仓库' },
      sha: { type: 'string', pattern: '^[0-9a-fA-F]{40}$', description: 'arm 必填，40 位完整提交 SHA' },
      timeoutMinutes: { type: 'integer', minimum: 1, maximum: EXTERNAL_WAIT_LIMITS.maxTimeoutMinutes, default: EXTERNAL_WAIT_LIMITS.defaultTimeoutMinutes, description: '多少分钟后超时，与 deadline 二选一' },
      deadline: { type: 'string', description: '截止时间，ISO 格式，不带时区时按北京时间，最远 24 小时后' },
      dedupeKey: { type: 'string', maxLength: EXTERNAL_WAIT_LIMITS.dedupeKeyChars, description: '默认由仓库、SHA 和类型组成。本话题内相同键的旧等待会被新等待取代' },
      note: { type: 'string', maxLength: EXTERNAL_WAIT_LIMITS.noteChars, description: '随唤醒原样附带的一行备注' },
      todo_id: { type: 'string', description: '可选，相关任务卡，只作标注，须属于本话题' },
      waitId: { type: 'string', description: 'cancel 时使用，与 dedupeKey 二选一' },
    },
  }
  register({
    name: 'wait_for_external',
    description: `让内核等待指定提交的 GitHub CI 出最终结论，等到后唤醒本话题一次，期间无需轮询或占用会话。全部通过、有失败、超时或连续查询出错都会唤醒，消息只写事实，不会推送、合入或部署。没有任何检查时继续等待，不算通过。每条等待只唤醒一次，不自动续期。每个话题最多同时 ${EXTERNAL_WAIT_LIMITS.armedPerTopic} 条。仅限总管会话，只能操作本话题的等待。`,
    inputSchema: waitForExternalSchema,
    execute: async (args, run) => {
      const unknown = Object.keys(args).filter(key => !Object.hasOwn(waitForExternalSchema.properties, key))
      if (unknown.length) return fail(`wait_for_external 不支持参数：${unknown.join('、').slice(0, 200)}`)
      const action = args.action ?? 'arm'
      if (!EXTERNAL_WAIT_ACTIONS.includes(action)) return fail(`action 只能是 ${EXTERNAL_WAIT_ACTIONS.join('、')}`)
      const topic = isChiefCaller(run) ? orchestrator.db.getTopicBySessionId(callerSessionId(run)) : null
      if (!topic) return fail('权限不足：wait_for_external 只能由话题的总管会话调用')
      const waits = orchestrator.externalWaits
      if (action === 'list') {
        const armed = waits.list(topic.id).map(waitReceipt)
        return ok({ waits: armed, total: armed.length, limit: EXTERNAL_WAIT_LIMITS.armedPerTopic })
      }
      if (action === 'cancel') return ok({ wait: waitReceipt(waits.cancel(topic.id, args)) })
      const { wait, replaced } = await waits.arm(topic.id, args)
      return ok({
        wait: waitReceipt(wait),
        ...(replaced.length ? { replaced } : {}),
        ...(topic.autopilot ? {} : { notice: '本话题未开 AUTO：结果出来后只在话题里留一条系统消息，不会自动开跑' }),
      })
    },
  })

  // 54–56. The caller guard above also applies. Only successful operations enter the audit ring.
  const idSchema = key => ({
    type: 'object', required: [key], additionalProperties: false,
    properties: { [key]: { type: 'string', minLength: 1 } },
  })
  function requiredId(args, key, tool) {
    const id = args[key]
    if (typeof id !== 'string' || !id.trim()) throw new Error(`${tool} 需要非空 ${key}`)
    return id.trim()
  }
  function chiefReceipt(run, tool, result, summary = result) {
    const data = { ok: true, ...result }
    const audit = { at: Date.now(), actor: 'chief', callerSessionId: callerSessionId(run), tool, ...summary }
    try {
      const previous = orchestrator.db.getKv(CHIEF_SAFE_OPS_AUDIT, [])
      const records = Array.isArray(previous) ? previous : []
      orchestrator.db.setKv(CHIEF_SAFE_OPS_AUDIT, [...records, audit].slice(-CHIEF_SAFE_OPS_AUDIT_MAX))
    } catch {
      return ok(data) // The operation already succeeded. Do not invite a retry or claim an audit was saved.
    }
    return ok({ ...data, audit }, JSON.stringify(data))
  }
  function todoReceipt(run, tool, todoId, from, phase) {
    orchestrator.emit?.('core.todo.updated', { todoId })
    return chiefReceipt(run, tool, { todoId, from, phase }, { todoId, from, to: phase })
  }

  register({
    name: 'resume_topic_queue',
    description: '仅总管。恢复暂停的话题消息队列并按顺序发送。话题运行中、停止中、已归档、结算未同步或上一回合尚未确认停止时拒绝。',
    inputSchema: idSchema('topic_id'),
    execute: async (args, run) => {
      if (!isChiefCaller(run)) return fail('权限不足：仅总管会话可调用 resume_topic_queue')
      const topicId = requiredId(args, 'topic_id', 'resume_topic_queue')
      const res = await orchestrator.resumeTopicQueue(topicId)
      orchestrator.emit?.('core.topic.updated', { topicId })
      return chiefReceipt(run, 'resume_topic_queue', {
        topicId, launched: Boolean(res?.launched), queuePaused: Boolean(res?.topic?.queuePaused),
      })
    },
  })

  register({
    name: 'reopen_todo',
    description: '仅总管。将已完成、已关闭或失败的任务卡重新打开到 todo，清除旧的合入、审查和测试门禁结果。',
    inputSchema: idSchema('todo_id'),
    execute: async (args, run) => {
      if (!isChiefCaller(run)) return fail('权限不足：仅总管会话可调用 reopen_todo')
      const todoId = requiredId(args, 'todo_id', 'reopen_todo')
      const from = orchestrator.db.getTodo(todoId)?.phase
      const { todo } = await orchestrator.reopenTodo({ todoId })
      return todoReceipt(run, 'reopen_todo', todoId, from, todo.phase)
    },
  })

  register({
    name: 'close_todo',
    description: '仅总管。仅可关闭 todo、queued、failed 阶段的任务卡。仍有工作在运行或关联会话尚未确认退出时拒绝，不能强制关闭。',
    inputSchema: idSchema('todo_id'),
    execute: async (args, run) => {
      if (!isChiefCaller(run)) return fail('权限不足：仅总管会话可调用 close_todo')
      if (args.force) return fail('close_todo 不支持 force：强制关闭仅限用户在看板操作')
      const todoId = requiredId(args, 'todo_id', 'close_todo')
      const todo = orchestrator.db.getTodo(todoId)
      if (!todo) return fail(`Todo not found: ${clampText(todoId, 200)}`)
      // Closing supersedes open decisions. Keep this check before the synchronous start of closeTodo.
      if (!['todo', 'queued', 'failed'].includes(todo.phase)) {
        return fail(`close_todo 仅允许关闭 todo、queued、failed 阶段的任务卡，当前阶段为 ${todo.phase}`)
      }
      const result = await orchestrator.closeTodo({ todoId, caller: 'chief' })
      return todoReceipt(run, 'close_todo', todoId, todo.phase, result.todo.phase)
    },
  })

  return tools
}

// create_schedule / update_schedule `target` argument: '' when omitted, otherwise only card | topic.
function scheduleTargetArg(value) {
  if (value === undefined || value === null || value === '') return ''
  const v = String(value).trim()
  if (v !== 'card' && v !== 'topic') throw new Error(`target 只能是 card（任务卡）或 topic（话题），收到：${v.slice(0, 40)}`)
  return v
}
