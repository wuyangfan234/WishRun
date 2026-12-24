// Declarative Decision & Delivery Cards protocol (#248, OPT-1 Slice 1).
// Pure JSON Schema validation, anti-HTML/JS/iframe guards, multi-question normalization,
// answer validation (never pre-selecting recommended/default; always keeping inline custom fallback),
// and host-authoritative delivery facts snapshot aggregation. Zero third-party dependencies.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'
import {
  MAX_OPTION_ID_CHARS,
  MAX_QUESTION_TEXT_CHARS,
  MAX_TITLE_CHARS,
  clampText,
  isGeneratedDiff,
} from './diff-budget.mjs'
import { isCodeKind, isDeployKind } from './text-deliverable.mjs'
import { isWorkspaceProject } from './project-setup.mjs'
import { IMAGE_ATTACHMENT_MIMES, MAX_ATTACHMENT_BYTES, attachmentHref } from '../shared/attachment-types.mjs'
import { isAllowedWorktreeAssetPath } from '../attachments.mjs'
import { documentUrl } from '../shared/reply-length.mjs'
import { isAffectedGate, mergeEligibility, pendingMergeFailure, selectionScale, snapshotBlockers } from './two-stage-gate.mjs'

export const CARD_SCHEMA_VERSION = 1
export const CARD_KINDS = Object.freeze(['decision', 'delivery', 'plan', 'note'])
export const CARD_STATUSES = Object.freeze(['open', 'put_aside', 'resolved', 'declined'])
export const CARD_ACTIVE_STATUSES = Object.freeze(['open', 'put_aside'])
export const CARD_TERMINAL_STATUSES = Object.freeze(['resolved', 'declined'])
export const CARD_RISK_DIMENSIONS = Object.freeze([
  'blastRadius',
  'behavior',
  'undo',
  'evidence',
  'sensitivity',
  'novelty',
  'dependencies',
])
export const CARD_RISK_LEVELS = Object.freeze(['low', 'medium', 'high'])
export const CARD_EVIDENCE_KINDS = Object.freeze(['attachment', 'document', 'repo_image', 'before_after'])
export const CARD_DELIVERY_ACTIONS = Object.freeze([
  'confirm_ui',
  'approve_merge',
  'approve_deploy',
  'confirm_plan',
  'complete',
  'request_changes',
  'acknowledge',
])

export const MAX_CARD_TITLE_CHARS = MAX_TITLE_CHARS
export const MAX_CARD_SUMMARY_CHARS = MAX_QUESTION_TEXT_CHARS
export const MAX_CARD_BODY_CHARS = 16_000
export const MAX_CARD_QUESTIONS = 8
export const MAX_CARD_OPTIONS_PER_QUESTION = 8
export const MAX_CARD_OPTION_LABEL_CHARS = 240
export const MAX_CARD_PRO_CON_CHARS = 300
export const MAX_CARD_EVIDENCE_ITEMS = 16
export const MAX_AUTO_DISCOVERED_EVIDENCE_IMAGES = 24
export const MAX_AUTO_DELIVERY_PAIRS = 12
export const MAX_AUTO_DELIVERY_EVIDENCE_ITEMS = 12
export const MAX_CARD_AFTER_STEPS = 10
export const MAX_CARD_AFTER_STEP_CHARS = 300
export const MAX_CARD_RISK_REASON_CHARS = 100
export const MAX_CARD_NOTE_CHARS = 4000
export const MAX_CARD_CUSTOM_TEXT_CHARS = 2000
export const MAX_ACKNOWLEDGE_CARDS = 200 // one page of `list-cards`
const MAX_SCHEMA_DEPTH = 10

const CARD_KIND_SET = new Set(CARD_KINDS)
const CARD_STATUS_SET = new Set(CARD_STATUSES)
const CARD_RISK_LEVEL_SET = new Set(CARD_RISK_LEVELS)
const CARD_DELIVERY_ACTION_SET = new Set(CARD_DELIVERY_ACTIONS)
const IMAGE_MIME_SET = new Set(IMAGE_ATTACHMENT_MIMES)
const RASTER_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i
const SAFE_ATTACHMENT_ID_RE = /^[A-Za-z0-9_-]{4,64}$/
const SAFE_DOCUMENT_ID_RE = /^[A-Za-z0-9_-]{4,64}$/
const SAFE_PROJECT_ID_RE = /^[A-Za-z0-9_-]{2,80}$/
const SAFE_TODO_ID_RE = /^[A-Za-z0-9_-]{3,80}$/
const CANONICAL_ATTACHMENT_URL_RE = /^\/api\/attachments\/([A-Za-z0-9_-]{4,64})$/
const CANONICAL_DOCUMENT_URL_RE = /^\/api\/documents\/([A-Za-z0-9_-]{4,64})$/
const CANONICAL_REPO_ASSET_URL_RE = /^\/api\/repo-asset\?([^#\s]+)$/
const EXTRACT_ATTACHMENT_RE = /\/api\/attachments\/([A-Za-z0-9_-]{4,64})/g
const EXTRACT_REPO_IMAGE_RE = /\/api\/projects\/([A-Za-z0-9_-]{2,80})\/image\?path=([^)\s"'<>]+)/g
const EXTRACT_REPO_ASSET_RE = /\/api\/repo-asset\?([^)\s"'<>]+)/g
const MAX_EVIDENCE_SCAN_DEPTH = 4
const MAX_EVIDENCE_MANIFEST_BYTES = 256 * 1024
const UI_SOURCE_EXT_RE = /\.(?:jsx|tsx|css|scss|sass|less|vue|svelte|html|htm|svg)$/i
const UI_SOURCE_DIR_RE = /(?:^|\/)(?:frontend\/src\/(?:components|styles|views|pages)|src\/(?:components|styles|ui|views|pages)|site)\//i
const TEST_PATH_RE = /(?:^|\/)(?:test|tests|__tests__|e2e|spec)\/|\.(?:test|spec)\.[a-z0-9]+$/i
const PLAN_CRITIQUE_HEADING = '## 独立方案批判（Critique）'

// Normalized lowercase keys strictly forbidden anywhere inside declarative card payloads.
const FORBIDDEN_MARKUP_KEYS = Object.freeze(new Set([
  'html',
  'rawhtml',
  'innerhtml',
  'outerhtml',
  'iframe',
  'srcdoc',
  'script',
  'scripts',
  'js',
  'javascript',
  'css',
  'style',
  'styles',
  'stylesheet',
  'component',
  'components',
  'render',
  'template',
  'customhtml',
  'unsafehtml',
  'dangerouslysetinnerhtml',
  'jsx',
  'tsx',
  'eval',
  'onload',
  'onclick',
  'onerror',
]))

const PRESELECTION_KEYS = Object.freeze(['selected', 'preselected', 'checked', 'defaultSelected', 'isSelected'])

const RISK_DIM_ALIASES = Object.freeze({
  blastradius: 'blastRadius',
  blast_radius: 'blastRadius',
  behavior: 'behavior',
  undo: 'undo',
  evidence: 'evidence',
  sensitivity: 'sensitivity',
  novelty: 'novelty',
  dependencies: 'dependencies',
})

const FORBIDDEN_RISK_SCORE_KEYS = Object.freeze(new Set([
  'score',
  'totalscore',
  'overallscore',
  'total',
  'overall',
  'rating',
]))

const EVIDENCE_ROLES = Object.freeze(new Set(['before', 'after', 'evidence']))

export function cardSchemaError(message, extra = {}) {
  return Object.assign(new Error(String(message || 'Card schema invalid')), { code: 'CARD_SCHEMA_INVALID', status: 400, ...extra })
}

export function cardForbiddenError(message, extra = {}) {
  return Object.assign(new Error(String(message || 'Card action forbidden')), { code: 'CARD_FORBIDDEN', status: 403, ...extra })
}

export function cardNotFoundError(cardId = '') {
  return Object.assign(new Error(cardId ? `Card not found: ${cardId}` : 'Card not found'), { code: 'CARD_NOT_FOUND', status: 404 })
}

export function cardStaleOfferError({ cardId = '', expectedOfferId = '', providedOfferId = '', revision = 0 } = {}) {
  return Object.assign(
    new Error(`卡片内容已更新（offer_id 校验失败，当前版本 r${revision || '?'}），请刷新最新卡片后重试`),
    { code: 'CARD_STALE_OFFER', status: 409, cardId, expectedOfferId, providedOfferId, revision },
  )
}

export function cardAlreadyClosedError(card) {
  return Object.assign(
    new Error(`卡片当前已处于终态（${card?.status || 'closed'}），不可重复操作`),
    { code: 'CARD_ALREADY_CLOSED', status: 409, cardId: card?.id || '', cardStatus: card?.status || '' },
  )
}

/** A user instruction would close a decision nobody answered. Carries the card to answer, or to give up explicitly. */
export function cardDecisionPendingError(card) {
  return Object.assign(
    new Error(`这张任务卡还有未答的决策「${card?.title || ''}」，发送会关闭它；请先到许愿台处理，或确认「发送并关闭这张卡」`),
    { code: 'CARD_DECISION_PENDING', status: 409, cardId: card?.id || '' },
  )
}

/** #350 A user write would approve a gate past its open card. Carries the card to approve it on. */
export function cardGatePendingError(card) {
  return Object.assign(
    new Error(`这一步要在许愿台拍板：「${card?.title || ''}」还没有处理，请打开这张卡核对后再决定`),
    { code: 'CARD_GATE_PENDING', status: 409, cardId: card?.id || '' },
  )
}

export function generateCardId() {
  return `card-${randomBytes(6).toString('hex')}`
}

export function generateLifecycleId() {
  return `clf-${randomBytes(8).toString('hex')}`
}

export function generateOfferId() {
  return `ofr-${randomBytes(8).toString('hex')}`
}

export function generateCardObservationId() {
  return `cobs-${randomBytes(6).toString('hex')}`
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeKey(key) {
  return String(key || '').trim().toLowerCase().replace(/[_-]/g, '')
}

/**
 * Recursively rejects arbitrary HTML/JS/CSS/iframe fields anywhere in an incoming card payload.
 */
export function assertDeclarativePayload(value, path = 'card', depth = 0) {
  if (depth > MAX_SCHEMA_DEPTH) {
    throw cardSchemaError(`${path} 嵌套层级过深（超过 ${MAX_SCHEMA_DEPTH} 层）`)
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertDeclarativePayload(value[i], `${path}[${i}]`, depth + 1)
    }
    return
  }
  if (!isPlainObject(value)) return
  for (const [k, v] of Object.entries(value)) {
    const norm = normalizeKey(k)
    if (FORBIDDEN_MARKUP_KEYS.has(norm)) {
      throw cardSchemaError(`声明式卡片禁止包含可执行或任意标记字段：${path}.${k}（严禁 HTML/JS/CSS/iframe）`)
    }
    assertDeclarativePayload(v, `${path}.${k}`, depth + 1)
  }
}

export function normalizeCardKind(raw, fallback = 'decision') {
  const val = String(raw ?? fallback ?? '').trim().toLowerCase()
  if (!CARD_KIND_SET.has(val)) {
    throw cardSchemaError(`无效的卡片类型 kind="${String(raw ?? '')}"，仅允许：${CARD_KINDS.join(' | ')}`)
  }
  return val
}

export function normalizeCardStatus(raw, fallback = 'open') {
  const val = String(raw ?? fallback ?? '').trim().toLowerCase()
  if (!CARD_STATUS_SET.has(val)) {
    throw cardSchemaError(`无效的卡片状态 status="${String(raw ?? '')}"，仅允许：${CARD_STATUSES.join(' | ')}`)
  }
  return val
}

function assertNoPreselection(rawOpt, where) {
  if (!isPlainObject(rawOpt)) return
  for (const key of PRESELECTION_KEYS) {
    if (rawOpt[key] === true) {
      throw cardSchemaError(`${where} 禁止预选选项（${key}=true）；recommended/default 仅作标记，由用户亲自选择`)
    }
  }
}

export function normalizeCardOption(rawOpt, idx = 0, { where = `options[${idx}]`, seenIds = new Set() } = {}) {
  if (typeof rawOpt === 'string') {
    const label = clampText(rawOpt.trim(), MAX_CARD_OPTION_LABEL_CHARS)
    if (!label) return null
    let id = `opt-${idx + 1}`
    while (seenIds.has(id)) id = `opt-${idx + 1}-${seenIds.size + 1}`
    seenIds.add(id)
    return { id, label }
  }
  if (!isPlainObject(rawOpt)) {
    throw cardSchemaError(`${where} 必须是字符串或对象`)
  }
  assertDeclarativePayload(rawOpt, where)
  assertNoPreselection(rawOpt, where)
  if (rawOpt.confirm_ui !== undefined && typeof rawOpt.confirm_ui !== 'boolean') {
    throw cardSchemaError(`${where}.confirm_ui 必须是布尔值`)
  }
  const confirmUi = rawOpt.confirm_ui === true
  const label = clampText(String(rawOpt.label ?? rawOpt.title ?? rawOpt.id ?? '').trim(), MAX_CARD_OPTION_LABEL_CHARS)
  if (!label) return null
  let id = clampText(String(rawOpt.id ?? `opt-${idx + 1}`).trim() || `opt-${idx + 1}`, MAX_OPTION_ID_CHARS)
  if (seenIds.has(id)) {
    id = `opt-${idx + 1}`
    while (seenIds.has(id)) id = `opt-${idx + 1}-${seenIds.size + 1}`
  }
  seenIds.add(id)
  const description = clampText(String(rawOpt.description ?? rawOpt.detail ?? '').trim(), MAX_CARD_PRO_CON_CHARS)
  const pro = clampText(String(rawOpt.pro ?? rawOpt.gain ?? '').trim(), MAX_CARD_PRO_CON_CHARS)
  const con = clampText(String(rawOpt.con ?? rawOpt.cost ?? rawOpt.tradeoff ?? '').trim(), MAX_CARD_PRO_CON_CHARS)
  const recommended = Boolean(rawOpt.recommended)
  const isDefault = Boolean(rawOpt.default ?? rawOpt.isDefault)
  const asBuilt = Boolean(rawOpt.asBuilt ?? rawOpt.as_built)
  return {
    id,
    // The user must see the effect of the choice even if the caller supplied a vague label.
    label: confirmUi ? clampText(`【确认 UI】${label}`, MAX_CARD_OPTION_LABEL_CHARS) : label,
    ...(confirmUi ? { confirmUi: true } : {}),
    ...(description ? { description } : {}),
    ...(pro ? { pro } : {}),
    ...(con ? { con } : {}),
    ...(recommended ? { recommended: true } : {}),
    ...(isDefault ? { default: true } : {}),
    ...(asBuilt ? { asBuilt: true } : {}),
  }
}

export function normalizeCardOptions(rawOptions, { where = 'options', maxOptions = MAX_CARD_OPTIONS_PER_QUESTION } = {}) {
  if (rawOptions === undefined || rawOptions === null) return []
  if (!Array.isArray(rawOptions)) {
    throw cardSchemaError(`${where} 必须是数组`)
  }
  const seenIds = new Set()
  const out = []
  for (let i = 0; i < rawOptions.length && out.length < maxOptions; i += 1) {
    const norm = normalizeCardOption(rawOptions[i], i, { where: `${where}[${i}]`, seenIds })
    if (norm) out.push(norm)
  }
  return out
}

export function normalizeCardQuestions({
  questions = undefined,
  title = '',
  why = '',
  recommendation = '',
  options = undefined,
  kind = 'decision',
} = {}) {
  if (questions !== undefined && questions !== null) {
    if (!Array.isArray(questions)) {
      throw cardSchemaError('questions 必须是数组')
    }
    if (questions.length > MAX_CARD_QUESTIONS) {
      throw cardSchemaError(`questions 最多包含 ${MAX_CARD_QUESTIONS} 题（收到 ${questions.length} 题）`)
    }
    const seenQIds = new Set()
    const normalized = []
    for (let i = 0; i < questions.length; i += 1) {
      const rawQ = questions[i]
      const where = `questions[${i}]`
      if (!isPlainObject(rawQ)) {
        throw cardSchemaError(`${where} 必须是对象`)
      }
      assertDeclarativePayload(rawQ, where)
      if (rawQ.allowCustom === false || rawQ.allow_custom === false) {
        throw cardSchemaError(`${where} 禁止关闭行内手写兜底（allowCustom 必须为 true）`)
      }
      const prompt = clampText(String(rawQ.prompt ?? rawQ.title ?? rawQ.question ?? '').trim(), MAX_CARD_SUMMARY_CHARS)
      if (!prompt) {
        throw cardSchemaError(`${where} 缺少非空题目 prompt/title`)
      }
      let qid = clampText(String(rawQ.id ?? `q-${i + 1}`).trim() || `q-${i + 1}`, MAX_OPTION_ID_CHARS)
      if (seenQIds.has(qid)) {
        throw cardSchemaError(`${where} 题目 id 重复：${qid}`)
      }
      seenQIds.add(qid)
      const qWhy = clampText(String(rawQ.why ?? rawQ.context ?? '').trim(), MAX_CARD_SUMMARY_CHARS)
      const qRec = clampText(String(rawQ.recommendation ?? '').trim(), MAX_CARD_SUMMARY_CHARS)
      const multiSelect = Boolean(rawQ.multiSelect ?? rawQ.multi_select)
      const customPlaceholder = clampText(String(rawQ.customPlaceholder ?? rawQ.custom_placeholder ?? '').trim(), 120)
      const opts = normalizeCardOptions(rawQ.options, { where: `${where}.options` })
      normalized.push({
        id: qid,
        prompt,
        ...(qWhy ? { why: qWhy } : {}),
        ...(qRec ? { recommendation: qRec } : {}),
        multiSelect,
        allowCustom: true,
        ...(customPlaceholder ? { customPlaceholder } : {}),
        options: opts,
      })
    }
    return normalized
  }

  // Legacy single-question form (ask_user with top-level title/why/recommendation/options)
  const opts = normalizeCardOptions(options, { where: 'options' })
  if (kind !== 'decision' && opts.length === 0) return []
  const prompt = clampText(String(title || '').trim() || '需要你的决策', MAX_CARD_SUMMARY_CHARS)
  const qWhy = clampText(String(why || '').trim(), MAX_CARD_SUMMARY_CHARS)
  const qRec = clampText(String(recommendation || '').trim(), MAX_CARD_SUMMARY_CHARS)
  return [{
    id: 'q-1',
    prompt,
    ...(qWhy ? { why: qWhy } : {}),
    ...(qRec ? { recommendation: qRec } : {}),
    multiSelect: false,
    allowCustom: true,
    options: opts,
  }]
}

export function buildRepoAssetUrl({ projectId = '', path = '', todoId = '' } = {}) {
  const pid = String(projectId || '').trim()
  const p = String(path || '').trim().replace(/^\.\//, '')
  if (!SAFE_PROJECT_ID_RE.test(pid) || !p) return ''
  const tid = String(todoId || '').trim()
  const safeTid = SAFE_TODO_ID_RE.test(tid) && isAllowedWorktreeAssetPath(p) ? tid : ''
  return `/api/repo-asset?projectId=${encodeURIComponent(pid)}&path=${encodeURIComponent(p)}${safeTid ? `&todoId=${encodeURIComponent(safeTid)}` : ''}`
}

function parseCanonicalRepoAssetUrl(rawUrl) {
  const m = CANONICAL_REPO_ASSET_URL_RE.exec(String(rawUrl || '').trim())
  if (!m) return null
  try {
    const sp = new URLSearchParams(m[1])
    const projectId = String(sp.get('projectId') || '').trim()
    const path = String(sp.get('path') || '').trim()
    const todoId = String(sp.get('todoId') || '').trim()
    if (!SAFE_PROJECT_ID_RE.test(projectId) || !path) return null
    if (todoId && !SAFE_TODO_ID_RE.test(todoId)) return null
    return { projectId, path, todoId }
  } catch {
    return null
  }
}

function assertSafeRepoImagePath(rawPath, where) {
  const p = String(rawPath || '').trim().replace(/^\.\//, '')
  if (!p || p.length > 400) throw cardSchemaError(`${where}.path 不能为空且不超过 400 字符`)
  if (p.startsWith('/') || p.includes('\\') || p.includes('\0') || p.includes('..') || p.includes(':')) {
    throw cardSchemaError(`${where}.path 包含非法路径片段或协议头：${p.slice(0, 80)}`)
  }
  if (!RASTER_IMAGE_EXT_RE.test(p)) {
    throw cardSchemaError(`${where}.path 仅支持光栅图片扩展名（.png/.jpg/.jpeg/.webp/.gif）`)
  }
  return p
}

function normalizeImageSubRef(raw, where, { defaultProjectId = '', defaultTodoId = '' } = {}) {
  if (!isPlainObject(raw)) {
    throw cardSchemaError(`${where} 必须是对象（attachment 或 repo_image）`)
  }
  assertDeclarativePayload(raw, where)
  const rawUrl = String(raw.url || '').trim()
  let kind = String(raw.kind || '').trim().toLowerCase()
  let attachmentId = String(raw.attachmentId ?? raw.attachment_id ?? (kind === 'attachment' ? raw.id : '') ?? '').trim()
  let path = String(raw.path ?? '').trim()
  let projectId = String(raw.projectId ?? raw.project_id ?? defaultProjectId ?? '').trim()
  let todoId = String(raw.todoId ?? raw.todo_id ?? defaultTodoId ?? '').trim()

  if (rawUrl) {
    const attMatch = CANONICAL_ATTACHMENT_URL_RE.exec(rawUrl)
    const repoMatch = parseCanonicalRepoAssetUrl(rawUrl)
    if (attMatch) {
      kind = 'attachment'
      attachmentId = attMatch[1]
    } else if (repoMatch) {
      kind = 'repo_image'
      projectId = projectId || repoMatch.projectId
      path = path || repoMatch.path
      todoId = todoId || repoMatch.todoId
    } else {
      throw cardSchemaError(`${where}.url 仅允许内核内部安全路径（/api/attachments/<id> 或 /api/repo-asset），禁止外部或脚本协议 URL`)
    }
  }
  if (!kind) {
    if (attachmentId) kind = 'attachment'
    else if (path) kind = 'repo_image'
  }
  if (kind === 'attachment') {
    if (!SAFE_ATTACHMENT_ID_RE.test(attachmentId)) {
      throw cardSchemaError(`${where} 附件 ID 非法：${attachmentId.slice(0, 64)}`)
    }
    return {
      kind: 'attachment',
      attachmentId,
      url: attachmentHref({ id: attachmentId }),
    }
  }
  if (kind === 'repo_image') {
    const safePath = assertSafeRepoImagePath(path, where)
    if (todoId && !SAFE_TODO_ID_RE.test(todoId)) {
      throw cardSchemaError(`${where}.todoId 非法：${todoId.slice(0, 64)}`)
    }
    const effectiveTodoId = todoId && isAllowedWorktreeAssetPath(safePath) ? todoId : ''
    const url = projectId
      ? (effectiveTodoId
          ? buildRepoAssetUrl({ projectId, path: safePath, todoId: effectiveTodoId })
          : `/api/projects/${encodeURIComponent(projectId)}/image?path=${encodeURIComponent(safePath)}`)
      : ''
    return {
      kind: 'repo_image',
      ...(projectId ? { projectId } : {}),
      ...(effectiveTodoId ? { todoId: effectiveTodoId } : {}),
      path: safePath,
      url,
    }
  }
  throw cardSchemaError(`${where} 仅允许 attachment 或 repo_image 图片引用`)
}

export function normalizeCardEvidence(rawEvidence, { defaultProjectId = '', defaultTodoId = '' } = {}) {
  if (rawEvidence === undefined || rawEvidence === null) return []
  if (!Array.isArray(rawEvidence)) {
    throw cardSchemaError('evidence 必须是数组')
  }
  if (rawEvidence.length > MAX_CARD_EVIDENCE_ITEMS) {
    throw cardSchemaError(`evidence 最多包含 ${MAX_CARD_EVIDENCE_ITEMS} 项`)
  }
  const out = []
  for (let i = 0; i < rawEvidence.length; i += 1) {
    const item = rawEvidence[i]
    const where = `evidence[${i}]`
    if (!isPlainObject(item)) {
      throw cardSchemaError(`${where} 必须是对象`)
    }
    assertDeclarativePayload(item, where)
    const label = clampText(String(item.label ?? item.title ?? '').trim(), 120)
    const caption = clampText(String(item.caption ?? '').trim(), 300)
    const rawRole = String(item.role || '').trim().toLowerCase()
    if (rawRole && !EVIDENCE_ROLES.has(rawRole)) {
      throw cardSchemaError(`${where}.role 仅允许 before | after | evidence`)
    }
    const rawUrl = String(item.url || '').trim()
    let kind = String(item.kind || '').trim().toLowerCase()
    let attachmentId = String(item.attachmentId ?? item.attachment_id ?? '').trim()
    let documentId = String(item.documentId ?? item.document_id ?? '').trim()
    let repoPath = String(item.path ?? '').trim()
    let repoProjectId = String(item.projectId ?? item.project_id ?? defaultProjectId ?? '').trim()
    let repoTodoId = String(item.todoId ?? item.todo_id ?? defaultTodoId ?? '').trim()
    const rawId = String(item.id || '').trim()

    if (rawUrl) {
      const attMatch = CANONICAL_ATTACHMENT_URL_RE.exec(rawUrl)
      const docMatch = CANONICAL_DOCUMENT_URL_RE.exec(rawUrl)
      const repoMatch = parseCanonicalRepoAssetUrl(rawUrl)
      if (attMatch) {
        kind = kind || 'attachment'
        attachmentId = attachmentId || attMatch[1]
      } else if (docMatch) {
        kind = kind || 'document'
        documentId = documentId || docMatch[1]
      } else if (repoMatch) {
        kind = kind || 'repo_image'
        repoProjectId = repoProjectId || repoMatch.projectId
        repoPath = repoPath || repoMatch.path
        repoTodoId = repoTodoId || repoMatch.todoId
      } else {
        throw cardSchemaError(`${where}.url 仅允许 /api/attachments/<id>、/api/documents/<id> 或 /api/repo-asset，禁止任意 URL/脚本协议`)
      }
    }

    if (!kind) {
      if (item.before !== undefined || item.after !== undefined) kind = 'before_after'
      else if (attachmentId || rawId.startsWith('att-')) kind = 'attachment'
      else if (documentId || rawId.startsWith('doc-')) kind = 'document'
      else if (repoPath) kind = 'repo_image'
    }

    if (kind === 'attachment' || kind === 'image') {
      const aid = attachmentId || rawId
      if (!SAFE_ATTACHMENT_ID_RE.test(aid)) {
        throw cardSchemaError(`${where} 缺少合法 attachment_id`)
      }
      out.push({
        kind: 'attachment',
        attachmentId: aid,
        url: attachmentHref({ id: aid }),
        ...(label ? { label } : {}),
        ...(caption ? { caption } : {}),
        ...(rawRole ? { role: rawRole } : {}),
      })
      continue
    }

    if (kind === 'document') {
      const did = documentId || rawId
      if (!SAFE_DOCUMENT_ID_RE.test(did)) {
        throw cardSchemaError(`${where} 缺少合法 document_id`)
      }
      out.push({
        kind: 'document',
        documentId: did,
        url: documentUrl(did),
        ...(label ? { label } : {}),
        ...(caption ? { caption } : {}),
      })
      continue
    }

    if (kind === 'repo_image') {
      const safePath = assertSafeRepoImagePath(repoPath, where)
      if (repoTodoId && !SAFE_TODO_ID_RE.test(repoTodoId)) {
        throw cardSchemaError(`${where}.todoId 非法：${repoTodoId.slice(0, 64)}`)
      }
      const effectiveTodoId = repoTodoId && isAllowedWorktreeAssetPath(safePath) ? repoTodoId : ''
      const url = repoProjectId
        ? (effectiveTodoId
            ? buildRepoAssetUrl({ projectId: repoProjectId, path: safePath, todoId: effectiveTodoId })
            : `/api/projects/${encodeURIComponent(repoProjectId)}/image?path=${encodeURIComponent(safePath)}`)
        : ''
      out.push({
        kind: 'repo_image',
        ...(repoProjectId ? { projectId: repoProjectId } : {}),
        ...(effectiveTodoId ? { todoId: effectiveTodoId } : {}),
        path: safePath,
        url,
        ...(label ? { label } : {}),
        ...(caption ? { caption } : {}),
        ...(rawRole ? { role: rawRole } : {}),
      })
      continue
    }

    if (kind === 'before_after') {
      if (!item.after) {
        throw cardSchemaError(`${where} before_after 必须包含 after 图片引用`)
      }
      const after = normalizeImageSubRef(item.after, `${where}.after`, { defaultProjectId, defaultTodoId })
      const before = item.before ? normalizeImageSubRef(item.before, `${where}.before`, { defaultProjectId, defaultTodoId }) : null
      out.push({
        kind: 'before_after',
        before,
        after,
        isNew: !before,
        ...(label ? { label } : {}),
        ...(caption ? { caption } : {}),
      })
      continue
    }

    throw cardSchemaError(`${where} 无效的 evidence.kind="${kind}"，仅允许：${CARD_EVIDENCE_KINDS.join(' | ')}`)
  }
  return out
}

/**
 * Optional 7-dimension risk self-assessment (no aggregate score, each dimension has level + <=100 char reason).
 */
export function normalizeCardRisk(rawRisk) {
  if (rawRisk === undefined || rawRisk === null) return null
  if (!isPlainObject(rawRisk)) {
    throw cardSchemaError('risk 必须是对象（7 维风险自评）')
  }
  assertDeclarativePayload(rawRisk, 'risk')
  const dimsInput = isPlainObject(rawRisk.dimensions) ? rawRisk.dimensions : rawRisk
  const dimensions = {}
  for (const [rawKey, entry] of Object.entries(dimsInput)) {
    const normKey = normalizeKey(rawKey)
    if (FORBIDDEN_RISK_SCORE_KEYS.has(normKey)) {
      throw cardSchemaError(`risk 刻意不算总分，禁止传入汇总分数字段：${rawKey}`)
    }
    const dim = RISK_DIM_ALIASES[rawKey.toLowerCase()] || RISK_DIM_ALIASES[normKey]
    if (!dim) {
      throw cardSchemaError(`risk 包含未知维度 "${rawKey}"，仅允许 7 维：${CARD_RISK_DIMENSIONS.join(', ')}`)
    }
    if (!isPlainObject(entry)) {
      throw cardSchemaError(`risk.${dim} 必须是对象 { level, reason }`)
    }
    const level = String(entry.level || '').trim().toLowerCase()
    if (!CARD_RISK_LEVEL_SET.has(level)) {
      throw cardSchemaError(`risk.${dim}.level 仅允许 ${CARD_RISK_LEVELS.join(' | ')}，收到 "${String(entry.level ?? '')}"`)
    }
    const reason = String(entry.reason ?? '').trim()
    if (!reason) {
      throw cardSchemaError(`risk.${dim}.reason 不能为空`)
    }
    if (reason.length > MAX_CARD_RISK_REASON_CHARS) {
      throw cardSchemaError(`risk.${dim}.reason 超过 ${MAX_CARD_RISK_REASON_CHARS} 字上限（当前 ${reason.length} 字）`)
    }
    dimensions[dim] = { level, reason }
  }
  if (Object.keys(dimensions).length === 0) {
    throw cardSchemaError(`risk 至少需提供 1 个维度（可选：${CARD_RISK_DIMENSIONS.join(', ')}）`)
  }
  return { dimensions }
}

export function normalizeCardActions(rawActions) {
  if (rawActions === undefined || rawActions === null) return []
  if (!Array.isArray(rawActions)) throw cardSchemaError('actions 必须是数组')
  const seen = new Set()
  const out = []
  for (let i = 0; i < rawActions.length && out.length < 6; i += 1) {
    const raw = rawActions[i]
    const id = typeof raw === 'string'
      ? raw.trim().toLowerCase()
      : (isPlainObject(raw) ? String(raw.id ?? raw.action ?? '').trim().toLowerCase() : '')
    if (!CARD_DELIVERY_ACTION_SET.has(id)) {
      throw cardSchemaError(`actions[${i}] 不合法，仅允许声明式宿主动作：${CARD_DELIVERY_ACTIONS.join(' | ')}`)
    }
    if (seen.has(id)) continue
    seen.add(id)
    const label = isPlainObject(raw) ? clampText(String(raw.label || '').trim(), 80) : ''
    out.push({ id, ...(label ? { label } : {}) })
  }
  return out
}

export function normalizeAfterSteps(rawSteps) {
  if (rawSteps === undefined || rawSteps === null) return []
  if (!Array.isArray(rawSteps)) throw cardSchemaError('afterSteps 必须是字符串数组')
  return rawSteps
    .map(s => clampText(String(s ?? '').trim(), MAX_CARD_AFTER_STEP_CHARS))
    .filter(Boolean)
    .slice(0, MAX_CARD_AFTER_STEPS)
}

/**
 * Validates and normalizes an incoming declarative card creation/revision payload.
 * Caller-supplied `facts` is ALWAYS rejected (fail-closed) when `rejectCallerFacts` is true.
 */
export function normalizeCardInput(raw = {}, {
  defaultProjectId = '',
  defaultTodoId = '',
  rejectCallerFacts = true,
} = {}) {
  if (!isPlainObject(raw)) {
    throw cardSchemaError('卡片参数必须是对象')
  }
  assertDeclarativePayload(raw, 'card')
  if (rejectCallerFacts && (raw.facts !== undefined && raw.facts !== null)) {
    throw cardSchemaError('facts 为宿主权威事实快照，禁止调用方伪造或传入')
  }
  const kind = normalizeCardKind(raw.kind, 'decision')
  const title = clampText(String(raw.title || '').trim(), MAX_CARD_TITLE_CHARS)
  if (!title) {
    throw cardSchemaError('卡片 title 不能为空')
  }
  const summary = clampText(String(raw.summary ?? raw.why ?? '').trim(), MAX_CARD_SUMMARY_CHARS)
  const body = clampText(String(raw.body ?? '').trim(), MAX_CARD_BODY_CHARS)
  const recommendation = clampText(String(raw.recommendation ?? '').trim(), MAX_CARD_SUMMARY_CHARS)
  const questions = normalizeCardQuestions({
    questions: raw.questions,
    title,
    why: summary,
    recommendation,
    options: raw.options,
    kind,
  })
  const uiOptions = questions.flatMap(q => q.options.filter(o => o.confirmUi))
  if (uiOptions.length && (kind !== 'decision' || questions.length !== 1 || questions[0].multiSelect || uiOptions.length !== 1)) {
    throw cardSchemaError('confirm_ui 仅允许标记单题单选决策中的一个确认选项')
  }
  const evidence = normalizeCardEvidence(raw.evidence, {
    defaultProjectId: raw.projectId || defaultProjectId,
    defaultTodoId: String(raw.todoId ?? raw.todo_id ?? defaultTodoId ?? '').trim(),
  })
  const risk = normalizeCardRisk(raw.risk)
  const actions = normalizeCardActions(raw.actions)
  const afterSteps = normalizeAfterSteps(raw.afterSteps ?? raw.after_steps)
  return {
    schemaVersion: CARD_SCHEMA_VERSION,
    kind,
    title,
    summary,
    body,
    recommendation,
    questions,
    evidence,
    risk,
    actions,
    afterSteps,
  }
}

// Distinct non-empty texts, in order. Objects are no text.
function storedTexts(...values) {
  const texts = values.map(v => (v && typeof v === 'object' && !Array.isArray(v) ? '' : (Array.isArray(v) ? v.join('；') : String(v ?? '')).trim()))
  return texts.filter((text, i) => text && texts.indexOf(text) === i)
}

/**
 * #346 The card input of a question an older kernel or page stored without a card. Reads the field names of those
 * records. A card has shorter texts and fewer options than such a record may have: whatever does not fit its field is
 * repeated in full in the body, where the user reads it before answering, and `truncated` names the field. The caller
 * keeps the record itself as it is.
 */
export function cardInputFromStoredQuestion(stored) {
  const truncated = new Set()
  const full = []
  // The first text is the field. A text that is cut there, and every further text, goes to the body.
  const field = (name, heading, max, ...values) => {
    const texts = storedTexts(...values)
    const cut = texts.length > 0 && texts[0].length > max
    if (cut) truncated.add(name)
    const rest = cut ? texts : texts.slice(1)
    if (rest.length) full.push(`**${heading}**\n\n${rest.join('\n\n')}`)
    return texts[0] || ''
  }
  const optionsOf = (list, heading, hasField = true) => {
    const options = (Array.isArray(list) ? list : []).map((raw, idx) => {
      const opt = isPlainObject(raw) ? raw : { label: raw }
      const text = (...values) => storedTexts(...values)[0] || ''
      const option = {
        id: text(opt.id) || `opt-${idx + 1}`,
        label: text(opt.label, opt.title, opt.id),
        description: text(opt.description, opt.detail),
        pro: text(opt.pro, opt.gain),
        con: text(opt.con, opt.cost, opt.tradeoff),
        recommended: Boolean(opt.recommended),
        default: Boolean(opt.default ?? opt.isDefault),
        asBuilt: Boolean(opt.asBuilt ?? opt.as_built),
      }
      if (option.label || !(option.description || option.pro || option.con)) return option
      return { ...option, label: `选项 ${idx + 1}` }
    }).filter(option => option.label)
    const over = options.length > MAX_CARD_OPTIONS_PER_QUESTION
    if ((!hasField && options.length) || over || options.some(o => o.label.length > MAX_CARD_OPTION_LABEL_CHARS || [o.description, o.pro, o.con].some(v => v.length > MAX_CARD_PRO_CON_CHARS))) {
      truncated.add(hasField ? 'options' : 'questions')
      const hint = hasField && over ? `（按钮只列出前 ${MAX_CARD_OPTIONS_PER_QUESTION} 项，要选其余选项，请用「其他 / 手写说明」写明）` : ''
      full.push([`**${heading}**${hint}\n`, ...options.flatMap((o, i) => [
        `${i + 1}. ${o.label}${o.recommended ? '（推荐）' : ''}`,
        ...[['说明', o.description], ['得到', o.pro], ['代价', o.con]].filter(([, v]) => v).map(([k, v]) => `   - ${k}：${v}`),
      ])].join('\n'))
    }
    return options
  }

  const title = field('title', '标题', MAX_CARD_TITLE_CHARS, stored.title, stored.waitingTitle, stored.question, stored.prompt) || '需要决策'
  const why = field('why', '说明', MAX_CARD_SUMMARY_CHARS, stored.summary, stored.why, stored.waitingOnYou)
  const recommendation = field('recommendation', '建议', MAX_CARD_SUMMARY_CHARS, stored.recommendation, stored.waitingRecommendation)
  const ids = new Set()
  const questions = (Array.isArray(stored.questions) ? stored.questions : []).filter(isPlainObject).map((q, i) => {
    const name = `第 ${i + 1} 题`
    let [id = `q-${i + 1}`] = storedTexts(q.id)
    if (ids.has(id)) id = `q-${i + 1}-${ids.size + 1}`
    ids.add(id)
    if (i === MAX_CARD_QUESTIONS) truncated.add('questions')
    // A question beyond the limit has no field at all.
    const room = i < MAX_CARD_QUESTIONS ? MAX_CARD_SUMMARY_CHARS : 0
    return {
      id,
      prompt: field('questions', `${name}题目`, room, q.prompt, q.title, q.question) || name,
      why: field('questions', `${name}说明`, room, q.why, q.context),
      recommendation: field('questions', `${name}建议`, room, q.recommendation),
      multiSelect: Boolean(q.multiSelect ?? q.multi_select),
      customPlaceholder: storedTexts(q.customPlaceholder, q.custom_placeholder)[0] || '',
      options: optionsOf(q.options, `${name}全部选项`, i < MAX_CARD_QUESTIONS),
    }
  }).slice(0, MAX_CARD_QUESTIONS)
  const options = questions.length ? [] : optionsOf([stored.options, stored.waitingOptions].find(list => Array.isArray(list) && list.length), '全部选项')
  // Tied to a card and its scope, not to the question: only the record and the audit trail keep them.
  for (const name of ['evidence', 'risk']) if (isPlainObject(stored[name]) || stored[name]?.length) truncated.add(name)

  const [ownBody = ''] = storedTexts(stored.body)
  let body = [ownBody, full.length ? `以下是这个历史问题在卡片字段里放不下的原文。\n\n${full.join('\n\n')}` : ''].filter(Boolean).join('\n\n---\n\n')
  if (body.length > MAX_CARD_BODY_CHARS) {
    truncated.add('body')
    const note = '\n\n（正文超出卡片上限，完整原文保存在本卡的审计记录里。）'
    body = clampText(body, MAX_CARD_BODY_CHARS - note.length) + note
  }
  return {
    input: { title, why, recommendation, body, ...(questions.length ? { questions } : { options }) },
    truncated: [...truncated],
  }
}

/**
 * Returns true if a decision card uses extended OPT-1 features (multi-question, multi-select,
 * custom question IDs, option pro/con/default/asBuilt/description metadata, evidence, risk, or body).
 * Every question of an extended card must be answered, on every resolution path (including `answer_question`).
 * A plain single-question card may also be answered with a note alone. Both need the current `offerId`.
 */
export function isExtendedDecisionCard(card) {
  if (!card || typeof card !== 'object') return false
  const questions = Array.isArray(card.questions) ? card.questions : []
  if (questions.length > 1) return true
  if (Array.isArray(card.evidence) && card.evidence.length > 0) return true
  if (card.risk && typeof card.risk === 'object') return true
  if (String(card.body || '').trim()) return true
  if (questions.length === 1) {
    const q = questions[0]
    if (q.multiSelect) return true
    if (q.id && q.id !== 'q-1') return true
    if (String(q.customPlaceholder || '').trim()) return true
    if (Array.isArray(q.options) && q.options.some(o => Boolean(o?.pro || o?.con || o?.description || o?.default || o?.asBuilt || o?.confirmUi))) {
      return true
    }
  }
  return false
}

/**
 * Normalizes and validates a user's resolution submission against a card's questions.
 * - Never auto-selects `recommended` or `default` when omitted.
 * - Supports multi-question `answers[]` (or `{ [questionId]: ... }`) AND single-question shorthand.
 * - Every question supports inline handwritten fallback (`customText` / `somethingElse`).
 */
export function validateDecisionResolution(card, {
  answers = undefined,
  optionId = '',
  optionIds = undefined,
  customText = '',
  somethingElse = '',
  note = '',
} = {}) {
  const questions = Array.isArray(card?.questions) ? card.questions : []
  const cleanNote = clampText(String(note || '').trim(), MAX_CARD_NOTE_CHARS)
  const topCustom = clampText(String(customText || somethingElse || '').trim(), MAX_CARD_CUSTOM_TEXT_CHARS)
  const topOptionId = String(optionId || '').trim()
  const topOptionIds = Array.isArray(optionIds) ? optionIds.map(x => String(x || '').trim()).filter(Boolean) : []

  if (questions.length === 0) {
    if (!topOptionId && !topOptionIds.length && !topCustom && !cleanNote) {
      throw cardSchemaError('决策卡拍板需提供选择或手写说明')
    }
    return {
      answers: [],
      primaryOptionId: topOptionId || topOptionIds[0] || '',
      customText: topCustom,
      note: cleanNote,
      formattedText: formatDecisionText({ questions, answers: [], primaryOptionId: topOptionId || topOptionIds[0] || '', customText: topCustom, note: cleanNote }),
    }
  }

  // Build map of incoming answers keyed by questionId.
  const byQid = new Map()
  if (Array.isArray(answers)) {
    for (let i = 0; i < answers.length; i += 1) {
      const a = answers[i]
      if (!isPlainObject(a)) throw cardSchemaError(`answers[${i}] 必须是对象`)
      assertDeclarativePayload(a, `answers[${i}]`)
      const qid = String(a.questionId ?? a.question_id ?? a.id ?? '').trim()
      if (!qid) throw cardSchemaError(`answers[${i}] 缺少 questionId`)
      if (byQid.has(qid)) throw cardSchemaError(`answers 中存在重复 questionId：${qid}`)
      byQid.set(qid, a)
    }
  } else if (isPlainObject(answers)) {
    assertDeclarativePayload(answers, 'answers')
    for (const [qid, val] of Object.entries(answers)) {
      if (typeof val === 'string') {
        byQid.set(qid, { questionId: qid, optionId: val })
      } else if (isPlainObject(val)) {
        byQid.set(qid, { ...val, questionId: qid })
      } else {
        throw cardSchemaError(`answers.${qid} 格式无效`)
      }
    }
  } else if (answers !== undefined && answers !== null) {
    throw cardSchemaError('answers 必须是数组或对象')
  }

  // Reject unknown questionIds explicitly (fail-closed).
  const validQids = new Set(questions.map(q => q.id))
  for (const qid of byQid.keys()) {
    if (!validQids.has(qid)) {
      throw cardSchemaError(`未知题目 questionId="${qid}"（本题组包含：${[...validQids].join(', ')}）`)
    }
  }

  // Single-question shorthand mapping when `answers` wasn't passed.
  if (byQid.size === 0 && questions.length === 1) {
    byQid.set(questions[0].id, {
      questionId: questions[0].id,
      optionId: topOptionId,
      optionIds: topOptionIds,
      customText: topCustom || (!topOptionId && !topOptionIds.length ? cleanNote : ''),
    })
  }

  const normalizedAnswers = []
  for (const q of questions) {
    const raw = byQid.get(q.id)
    if (!raw) {
      throw cardSchemaError(`缺少题目 ${q.id}（${q.prompt.slice(0, 40)}）的答复；系统不会自动预选 recommended/default 项`)
    }
    const qCustom = clampText(String(raw.customText ?? raw.custom_text ?? raw.somethingElse ?? raw.something_else ?? raw.otherText ?? '').trim(), MAX_CARD_CUSTOM_TEXT_CHARS)
    const rawOptList = Array.isArray(raw.optionIds ?? raw.option_ids)
      ? (raw.optionIds ?? raw.option_ids).map(x => String(x || '').trim()).filter(Boolean)
      : []
    const singleOpt = String(raw.optionId ?? raw.option_id ?? '').trim()
    const chosenIds = [...new Set([...(singleOpt ? [singleOpt] : []), ...rawOptList])]

    if (!q.multiSelect && chosenIds.length > 1) {
      throw cardSchemaError(`题目 ${q.id} 为单选题，不能同时选择多个选项`)
    }

    const optById = new Map((q.options || []).map(o => [o.id, o]))
    for (const cid of chosenIds) {
      if (!optById.has(cid)) {
        const valid = [...optById.keys()]
        throw cardSchemaError(`题目 ${q.id} 选项 "${cid}" 不存在${valid.length ? `（可选：${valid.join(', ')}）` : '（本题无预设选项，请用 customText 手写答复）'}`)
      }
    }

    if (chosenIds.length === 0 && !qCustom) {
      throw cardSchemaError(`题目 ${q.id} 必须选择一个选项或填写手写说明（customText）；系统不会自动预选 recommended/default 项`)
    }

    normalizedAnswers.push({
      questionId: q.id,
      prompt: q.prompt,
      optionIds: chosenIds,
      optionId: chosenIds[0] || '',
      optionLabels: chosenIds.map(id => optById.get(id)?.label || id),
      ...(qCustom ? { customText: qCustom } : {}),
    })
  }

  const primaryOptionId = normalizedAnswers[0]?.optionId || ''
  // Avoid duplicating note when single-question shorthand used cleanNote as customText.
  const effectiveNote = (questions.length === 1 && !topOptionId && !topOptionIds.length && !topCustom && cleanNote && normalizedAnswers[0]?.customText === cleanNote)
    ? ''
    : cleanNote

  return {
    answers: normalizedAnswers,
    primaryOptionId,
    customText: questions.length === 1 ? (normalizedAnswers[0]?.customText || '') : topCustom,
    note: cleanNote,
    formattedText: formatDecisionText({
      questions,
      answers: normalizedAnswers,
      primaryOptionId,
      customText: questions.length === 1 ? (topCustom || '') : topCustom,
      note: effectiveNote,
      rawNote: cleanNote,
      usedLegacySingleShorthand: questions.length === 1 && !Array.isArray(answers) && !isPlainObject(answers),
    }),
  }
}

export function formatDecisionText({
  questions = [],
  answers = [],
  primaryOptionId = '',
  customText = '',
  note = '',
  rawNote = note,
  usedLegacySingleShorthand = false,
} = {}) {
  // Preserve exact legacy format for single-question optionId + note submissions.
  if (usedLegacySingleShorthand && questions.length <= 1 && !customText) {
    return [primaryOptionId ? `选择: ${primaryOptionId}` : '', rawNote].filter(Boolean).join('；')
  }
  // Whoever reads the answer may only see this text, and a generated id (`opt-1`) says nothing: name the option too.
  const chosen = a => a.optionIds.map((id, j) => (a.optionLabels[j] && a.optionLabels[j] !== id ? `${id} (${a.optionLabels[j]})` : id)).join(', ')
  if (answers.length === 1) {
    const a = answers[0]
    const parts = []
    if (a.optionIds.length) parts.push(`选择: ${chosen(a)}`)
    if (a.customText) parts.push(`手写补充: ${a.customText}`)
    if (note) parts.push(note)
    return parts.join('；')
  }
  if (answers.length > 1) {
    const lines = answers.map((a, idx) => {
      const chunks = []
      if (a.optionIds.length) chunks.push(chosen(a))
      if (a.customText) chunks.push(`手写: ${a.customText}`)
      return `${idx + 1}. [${a.questionId}] ${a.prompt} -> ${chunks.join('；')}`
    })
    if (note) lines.push(`附言：${note}`)
    return lines.join('\n')
  }
  return [primaryOptionId ? `选择: ${primaryOptionId}` : '', customText, note].filter(Boolean).join('；')
}

/**
 * Projects a declarative decision card into the backward-compatible `todo.question` / `topic.waiting` object.
 * Keeps every legacy key (`title`, `why`, `recommendation`, `options`, `askedAt`, `answeredAt`, `answeredOptionId`, `answeredText`)
 * while attaching additive card protocol metadata (`cardId`, `lifecycleId`, `offerId`, `revision`, `questions`, `evidence`, `risk`).
 */
export function buildCompatQuestionFromCard(card, { askedAt = Date.now(), legacyOptions = null } = {}) {
  const firstQ = Array.isArray(card.questions) && card.questions.length ? card.questions[0] : null
  const projectedOptions = Array.isArray(legacyOptions)
    ? legacyOptions
    : (firstQ?.options || []).map(o => ({
        id: o.id,
        label: o.label,
        ...(o.confirmUi ? { confirmUi: true } : {}),
        ...(o.recommended ? { recommended: true } : {}),
        ...(o.default ? { default: true } : {}),
        ...(o.asBuilt ? { asBuilt: true } : {}),
        ...(o.pro ? { pro: o.pro } : {}),
        ...(o.con ? { con: o.con } : {}),
        ...(o.description ? { description: o.description } : {}),
      }))
  return {
    title: card.title,
    why: card.summary || firstQ?.why || '',
    recommendation: card.recommendation || firstQ?.recommendation || '',
    options: projectedOptions,
    askedAt,
    answeredAt: 0,
    answeredOptionId: '',
    answeredText: '',
    // Additive OPT-1 Slice 1 fields (backward compatible with all existing readers).
    cardId: card.id,
    lifecycleId: card.lifecycleId,
    offerId: card.offerId,
    revision: card.revision,
    questions: card.questions,
    ...(card.body ? { body: card.body } : {}),
    ...(Array.isArray(card.evidence) && card.evidence.length ? { evidence: card.evidence } : {}),
    ...(card.risk ? { risk: card.risk } : {}),
  }
}

/**
 * Returns non-generated, non-test UI/frontend changed paths from a todo's recorded diff entries.
 */
export function extractUiChangedPaths(diffs = []) {
  const out = []
  const seen = new Set()
  for (const entry of Array.isArray(diffs) ? diffs : []) {
    if (!entry || typeof entry !== 'object') continue
    const rawPath = String(entry.path || '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
    if (!rawPath || seen.has(rawPath)) continue
    if (entry.generated || isGeneratedDiff(rawPath, entry.hunk)) continue
    if (TEST_PATH_RE.test(rawPath)) continue
    if (UI_SOURCE_EXT_RE.test(rawPath) || UI_SOURCE_DIR_RE.test(rawPath)) {
      seen.add(rawPath)
      out.push(rawPath)
    }
  }
  return out
}

export function hasUiDiffChanges(diffs = []) {
  return extractUiChangedPaths(diffs).length > 0
}

function naturalCompare(a, b) {
  return String(a || '').localeCompare(String(b || ''), undefined, { numeric: true, sensitivity: 'base' })
}

function imageIdentityKey(img) {
  if (!img || typeof img !== 'object') return ''
  if (img.kind === 'attachment' && img.attachmentId) return `att:${img.attachmentId}`
  if (img.kind === 'repo_image' && img.path) {
    return `repo:${String(img.projectId || '').trim()}:${String(img.path).trim().replace(/^\.\//, '')}`
  }
  return ''
}

function classifyBeforeAfterCandidate(img) {
  if (!img || (img.kind !== 'attachment' && img.kind !== 'repo_image')) return null
  const rawPath = String(img.path || img.originalName || img.label || '').trim().replace(/\\/g, '/')
  const segments = rawPath.split('/').filter(Boolean)
  const baseName = segments.pop() || rawPath
  const stem = baseName.replace(/\.[^.]+$/, '')
  const explicitRole = String(img.role || '').trim().toLowerCase()

  // Detect role from explicit metadata, parent folder (`before/` / `after/` / `old/` / `new/`), or filename tokens.
  const parentDirs = segments.map(s => s.toLowerCase())
  const hasDirBefore = parentDirs.some(s => s === 'before' || s === 'old' || s === 'baseline')
  const hasDirAfter = parentDirs.some(s => s === 'after' || s === 'new' || s === 'updated')

  const BEFORE_STRONG_RE = /(^|[_\-.\s])(before|baseline)([_\-.\s]|$)|改前|旧版/i
  const AFTER_STRONG_RE = /(^|[_\-.\s])after([_\-.\s]|$)|改后|新版/i
  const OLD_SOFT_RE = /(^|[_\-.\s])old([_\-.\s]|$)/i
  const NEW_SOFT_RE = /(^|[_\-.\s])new([_\-.\s]|$)/i

  const isStrongBefore = explicitRole === 'before' || hasDirBefore || BEFORE_STRONG_RE.test(stem)
  const isStrongAfter = explicitRole === 'after' || hasDirAfter || AFTER_STRONG_RE.test(stem)
  const isSoftBefore = !isStrongBefore && !isStrongAfter && OLD_SOFT_RE.test(stem)
  const isSoftAfter = !isStrongBefore && !isStrongAfter && NEW_SOFT_RE.test(stem)

  let side = ''
  let soft = false
  if (isStrongBefore && !isStrongAfter) side = 'before'
  else if (isStrongAfter && !isStrongBefore) side = 'after'
  else if (isSoftBefore && !isSoftAfter) { side = 'before'; soft = true }
  else if (isSoftAfter && !isSoftBefore) { side = 'after'; soft = true }
  else return null

  const stripRoleToken = (text, s) => {
    let cleaned = String(text || '').toLowerCase()
    if (s === 'before') {
      cleaned = cleaned
        .replace(/(^|[_\-.\s])(before|baseline|old)([_\-.\s]|$)/gi, '$1$3')
        .replace(/改前|旧版/g, '')
    } else {
      cleaned = cleaned
        .replace(/(^|[_\-.\s])(after|new|updated)([_\-.\s]|$)/gi, '$1$3')
        .replace(/改后|新版/g, '')
    }
    cleaned = cleaned.replace(/[_\-.\s]+/g, '-').replace(/^-|-$/g, '')
    return cleaned || '__default__'
  }

  const key = stripRoleToken(stem, side)
  const baseKey = key.replace(/^\d+[-_.\s]+/, '').replace(/^-|-$/g, '') || key
  return { img, side, soft, key, baseKey, name: stem }
}

export function inferBeforeAfterRole(img) {
  const c = classifyBeforeAfterCandidate(img)
  if (!c || c.soft) return ''
  return c.side
}

function isFilenameLikeLabel(label, img) {
  const clean = String(label || '').trim().toLowerCase()
  if (!clean) return true
  const orig = String(img?.originalName || '').trim().toLowerCase()
  const pathVal = String(img?.path || '').trim().toLowerCase()
  const base = pathVal.split('/').pop() || ''
  const stem = base.replace(/\.[^.]+$/, '')
  return clean === orig || clean === pathVal || clean === base || clean === stem
}

/**
 * Pairs host-verified before/after images (by explicit role, folder segment, or filename token)
 * into declarative `before_after` evidence entries so UI delivery cards immediately render
 * side-by-side / slider / toggle compare.
 */
export function pairBeforeAfterImages(images = [], { maxPairs = MAX_AUTO_DELIVERY_PAIRS } = {}) {
  const list = Array.isArray(images) ? images : []
  const limit = Math.max(0, Math.min(MAX_CARD_EVIDENCE_ITEMS, Math.floor(Number(maxPairs) || MAX_AUTO_DELIVERY_PAIRS)))
  if (!list.length || limit === 0) return []

  const befores = []
  const afters = []
  for (let i = 0; i < list.length; i += 1) {
    const classified = classifyBeforeAfterCandidate(list[i])
    if (!classified) continue
    classified.origIdx = i
    if (classified.side === 'before') befores.push(classified)
    else if (classified.side === 'after') afters.push(classified)
  }
  if (!befores.length || !afters.length) return []

  const toSubRef = img => (img.kind === 'attachment'
    ? { kind: 'attachment', attachmentId: img.attachmentId }
    : {
        kind: 'repo_image',
        projectId: img.projectId,
        ...(img.todoId ? { todoId: img.todoId } : {}),
        path: img.path,
      })

  const usedBefore = new Set()
  const usedAfter = new Set()
  const matched = []

  const tryMatch = (matcher, allowSoft = true) => {
    for (let ai = 0; ai < afters.length; ai += 1) {
      if (usedAfter.has(ai)) continue
      const afterItem = afters[ai]
      if (!allowSoft && afterItem.soft) continue
      const bi = befores.findIndex((b, idx) => !usedBefore.has(idx) && (!b.soft || allowSoft) && matcher(b, afterItem))
      if (bi < 0) continue
      usedBefore.add(bi)
      usedAfter.add(ai)
      matched.push({ beforeItem: befores[bi], afterItem })
    }
  }

  // Pass 1: exact stem key match (e.g. `01-desktop-before` <-> `01-desktop-after`, `before/home` <-> `after/home`)
  tryMatch((b, a) => b.key === a.key && (b.soft === a.soft || (!b.soft && !a.soft)), true)
  // Pass 2: numeric-prefix-stripped key match (e.g. `01-before-home` <-> `02-after-home`)
  tryMatch((b, a) => b.baseKey !== '__default__' && b.baseKey === a.baseKey && (b.soft === a.soft || (!b.soft && !a.soft)), true)
  // Pass 3: single strong before + single strong after fallback
  const strongBefores = befores.filter(b => !b.soft)
  const strongAfters = afters.filter(a => !a.soft)
  if (matched.length === 0 && strongBefores.length === 1 && strongAfters.length === 1) {
    matched.push({ beforeItem: strongBefores[0], afterItem: strongAfters[0] })
  }

  // Preserve manifest/input ordering of matched pairs regardless of which matching pass paired them.
  matched.sort((a, b) => Math.min(a.beforeItem.origIdx, a.afterItem.origIdx) - Math.min(b.beforeItem.origIdx, b.afterItem.origIdx))

  return matched.slice(0, limit).map(({ beforeItem, afterItem }) => {
    const preferredLabel = (!isFilenameLikeLabel(afterItem.img.label, afterItem.img) && afterItem.img.label)
      || (!isFilenameLikeLabel(beforeItem.img.label, beforeItem.img) && beforeItem.img.label)
      || (afterItem.baseKey !== '__default__' ? afterItem.baseKey : (afterItem.key !== '__default__' ? afterItem.key : 'Before / After'))
    const caption = clampText(String(afterItem.img.caption || beforeItem.img.caption || '').trim(), 300)
    return {
      kind: 'before_after',
      before: toSubRef(beforeItem.img),
      after: toSubRef(afterItem.img),
      label: clampText(preferredLabel, 120),
      ...(caption ? { caption } : {}),
    }
  })
}

/**
 * Assembles declarative visual evidence (`before_after` pairs first, followed by remaining
 * standalone verified images/diagrams) for any card type (`delivery` / `plan` / `decision` / `note`).
 */
export function buildAutoVisualEvidence(images = [], {
  maxItems = MAX_AUTO_DELIVERY_EVIDENCE_ITEMS,
  maxPairs = MAX_AUTO_DELIVERY_PAIRS,
} = {}) {
  const list = Array.isArray(images) ? images : []
  const itemLimit = Math.max(0, Math.min(MAX_CARD_EVIDENCE_ITEMS, Math.floor(Number(maxItems) || MAX_AUTO_DELIVERY_EVIDENCE_ITEMS)))
  if (!list.length || itemLimit === 0) return []
  const pairLimit = Math.max(0, Math.min(itemLimit, Math.floor(Number(maxPairs) || MAX_AUTO_DELIVERY_PAIRS)))
  const pairedEvidence = pairBeforeAfterImages(list, { maxPairs: pairLimit })
  const coveredKeys = new Set()
  for (const pair of pairedEvidence) {
    const bk = imageIdentityKey(pair.before)
    const ak = imageIdentityKey(pair.after)
    if (bk) coveredKeys.add(bk)
    if (ak) coveredKeys.add(ak)
  }
  const autoEvidence = [...pairedEvidence]
  for (const img of list) {
    if (autoEvidence.length >= itemLimit) break
    const k = imageIdentityKey(img)
    if (!k || coveredKeys.has(k)) continue
    coveredKeys.add(k)
    if (img.kind === 'attachment') {
      autoEvidence.push({
        kind: 'attachment',
        attachmentId: img.attachmentId,
        ...(img.label ? { label: img.label } : {}),
        ...(img.caption ? { caption: img.caption } : {}),
        ...(img.role ? { role: img.role } : {}),
      })
    } else if (img.kind === 'repo_image') {
      autoEvidence.push({
        kind: 'repo_image',
        projectId: img.projectId,
        ...(img.todoId ? { todoId: img.todoId } : {}),
        path: img.path,
        ...(img.label ? { label: img.label } : {}),
        ...(img.caption ? { caption: img.caption } : {}),
        ...(img.role ? { role: img.role } : {}),
      })
    }
  }
  return autoEvidence
}

/**
 * Appends uncovered auto-discovered visual evidence (paired `before_after` first, then standalone
 * diagrams/screenshots) after caller-provided explicit evidence while preserving caller order and hard cap.
 */
export function mergeAutoVisualEvidence(explicitEvidence = [], discoveredImages = [], {
  maxItems = MAX_CARD_EVIDENCE_ITEMS,
  maxPairs = MAX_AUTO_DELIVERY_PAIRS,
} = {}) {
  const base = Array.isArray(explicitEvidence) ? explicitEvidence : []
  const discovered = Array.isArray(discoveredImages) ? discoveredImages : []
  const cap = Math.max(0, Math.min(MAX_CARD_EVIDENCE_ITEMS, Math.floor(Number(maxItems) || MAX_CARD_EVIDENCE_ITEMS)))
  if (!discovered.length || base.length >= cap) return base

  const coveredKeys = new Set()
  for (const ev of base) {
    if (!ev || typeof ev !== 'object') continue
    if (ev.kind === 'attachment' || ev.kind === 'repo_image') {
      const k = imageIdentityKey(ev)
      if (k) coveredKeys.add(k)
    } else if (ev.kind === 'before_after') {
      const bk = imageIdentityKey(ev.before)
      const ak = imageIdentityKey(ev.after)
      if (bk) coveredKeys.add(bk)
      if (ak) coveredKeys.add(ak)
    }
  }

  const uncovered = discovered.filter(img => {
    const k = imageIdentityKey(img)
    return Boolean(k && !coveredKeys.has(k))
  })
  if (!uncovered.length) return base

  const remaining = cap - base.length
  const extraRaw = buildAutoVisualEvidence(uncovered, { maxItems: remaining, maxPairs: Math.min(maxPairs, remaining) })
  if (!extraRaw.length) return base
  return [...base, ...extraRaw]
}

function loadEvidenceManifest(dirAbs, realEvidenceRoot) {
  const orderByKey = new Map()
  const metaByKey = new Map()
  let nextIdx = 0

  const recordFile = (rawFile, meta = {}) => {
    const clean = String(rawFile || '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
    if (!clean) return
    const keys = [clean.toLowerCase(), basename(clean).toLowerCase()]
    const idx = nextIdx
    nextIdx += 1
    for (const k of keys) {
      if (!orderByKey.has(k)) orderByKey.set(k, idx)
      const prev = metaByKey.get(k) || {}
      metaByKey.set(k, {
        label: prev.label || clampText(String(meta.label || '').trim(), 120),
        caption: prev.caption || clampText(String(meta.caption || '').trim(), 300),
        role: prev.role || (EVIDENCE_ROLES.has(String(meta.role || '').toLowerCase()) ? String(meta.role).toLowerCase() : ''),
      })
    }
  }

  for (const name of ['report.json', 'manifest.json']) {
    const candidate = join(dirAbs, name)
    if (!existsSync(candidate)) continue
    let realFile = ''
    try {
      realFile = realpathSync(candidate)
    } catch {
      continue
    }
    if (!realFile.startsWith(realEvidenceRoot + sep)) continue
    let st
    try {
      st = statSync(realFile)
    } catch {
      continue
    }
    if (!st.isFile() || st.size <= 0 || st.size > MAX_EVIDENCE_MANIFEST_BYTES) continue
    let parsed
    try {
      parsed = JSON.parse(readFileSync(realFile, 'utf8'))
    } catch {
      continue
    }
    if (!isPlainObject(parsed)) continue
    if (Array.isArray(parsed.pairs)) {
      for (const pair of parsed.pairs) {
        if (!isPlainObject(pair)) continue
        const label = String(pair.label || pair.title || '').trim()
        const caption = String(pair.caption || '').trim()
        if (typeof pair.before === 'string') recordFile(pair.before, { label, caption, role: 'before' })
        if (typeof pair.after === 'string') recordFile(pair.after, { label, caption, role: 'after' })
      }
    }
    for (const listKey of ['scenarios', 'shots', 'images', 'files']) {
      if (!Array.isArray(parsed[listKey])) continue
      for (const entry of parsed[listKey]) {
        if (typeof entry === 'string') {
          recordFile(entry)
        } else if (isPlainObject(entry)) {
          const f = entry.fileName || entry.file || entry.path || entry.name || ''
          recordFile(f, {
            label: entry.label || entry.title || '',
            caption: entry.caption || entry.description || '',
            role: entry.role || '',
          })
        }
      }
    }
    break
  }

  return { orderByKey, metaByKey }
}

/**
 * Safely auto-discovers this task card's visual evidence images from its worktree (or merged repo
 * fallback after worktree cleanup). Strictly confined to `<root>/evidence/` with symlink containment,
 * raster-only extension checks, card-number scoping (`evidence/k<N>-<slug>/`, `evidence/k<N>-<name>`, plus
 * non-deleted `todo.diffs` under `evidence/`), before/after pair-first prioritization, manifest /
 * natural ordering, and a hard image cap (`maxImages`, default 24).
 */
export function discoverWorktreeEvidenceImages({
  todo,
  project = null,
  maxImages = MAX_AUTO_DISCOVERED_EVIDENCE_IMAGES,
} = {}) {
  if (!todo || typeof todo !== 'object') return []
  const pid = String(todo.projectId || project?.id || '').trim()
  const tid = String(todo.id || '').trim()
  const num = Number(todo.number || 0)
  const cap = Math.max(0, Math.min(MAX_AUTO_DISCOVERED_EVIDENCE_IMAGES, Math.floor(Number(maxImages) || MAX_AUTO_DISCOVERED_EVIDENCE_IMAGES)))
  if (!SAFE_PROJECT_ID_RE.test(pid) || cap === 0) return []

  const worktreeDir = String(todo.worktreePath || '').trim()
  const repoDir = String(project?.repoPath || '').trim()
  const scanRoot = (worktreeDir && existsSync(worktreeDir))
    ? worktreeDir
    : (repoDir && existsSync(repoDir) ? repoDir : '')
  if (!scanRoot) return []

  let realRoot = ''
  let realEvidence = ''
  try {
    realRoot = realpathSync(resolve(scanRoot))
    const evDir = join(realRoot, 'evidence')
    if (!existsSync(evDir)) return []
    realEvidence = realpathSync(evDir)
    if (realEvidence !== realRoot && !realEvidence.startsWith(realRoot + sep)) return []
    if (!statSync(realEvidence).isDirectory()) return []
  } catch {
    return []
  }

  const found = new Map()
  const inspectSafeFile = absPath => {
    try {
      lstatSync(absPath)
      const realTarget = realpathSync(absPath)
      if (!realTarget.startsWith(realEvidence + sep) || !realTarget.startsWith(realRoot + sep)) return null
      const st = statSync(realTarget)
      if (!st.isFile() || st.size <= 0 || st.size > MAX_ATTACHMENT_BYTES) return null
      const relPath = relative(realRoot, realTarget).split(sep).join('/')
      if (!relPath.startsWith('evidence/') || relPath.startsWith('evidence/tmp/')) return null
      if (relPath.includes('..') || relPath.includes('\\') || relPath.includes(':') || relPath.includes('\0')) return null
      if (!RASTER_IMAGE_EXT_RE.test(relPath)) return null
      return { relPath, realTarget }
    } catch {
      return null
    }
  }

  const addCandidate = (absPath, { priority = 0, manifestIdx = Number.MAX_SAFE_INTEGER, label = '', caption = '', role = '' } = {}) => {
    const safe = inspectSafeFile(absPath)
    if (!safe) return
    const existing = found.get(safe.relPath)
    if (existing) {
      if (priority < existing.priority) existing.priority = priority
      if (manifestIdx < existing.manifestIdx) existing.manifestIdx = manifestIdx
      if (!existing.label && label) existing.label = label
      if (!existing.caption && caption) existing.caption = caption
      if (!existing.role && role) existing.role = role
      return
    }
    found.set(safe.relPath, {
      relPath: safe.relPath,
      priority,
      manifestIdx,
      label: clampText(String(label || '').trim(), 120),
      caption: clampText(String(caption || '').trim(), 300),
      role: EVIDENCE_ROLES.has(String(role || '').toLowerCase()) ? String(role).toLowerCase() : '',
    })
  }

  const walkCardDir = (dirAbs, cardDirRoot, manifest, depth = 0) => {
    if (depth > MAX_EVIDENCE_SCAN_DEPTH) return
    let entries
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => naturalCompare(a.name, b.name))
    for (const entry of entries) {
      if (!entry.name || entry.name.startsWith('.') || entry.name === 'tmp') continue
      const childAbs = join(dirAbs, entry.name)
      let realChild = ''
      let st
      try {
        lstatSync(childAbs)
        realChild = realpathSync(childAbs)
        if (!realChild.startsWith(realEvidence + sep)) continue
        st = statSync(realChild)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        walkCardDir(realChild, cardDirRoot, manifest, depth + 1)
      } else if (st.isFile() && RASTER_IMAGE_EXT_RE.test(entry.name)) {
        const subRel = relative(cardDirRoot, realChild).split(sep).join('/').toLowerCase()
        const baseLower = entry.name.toLowerCase()
        const mIdx = manifest.orderByKey.has(subRel)
          ? manifest.orderByKey.get(subRel)
          : (manifest.orderByKey.has(baseLower) ? manifest.orderByKey.get(baseLower) : Number.MAX_SAFE_INTEGER)
        const mMeta = manifest.metaByKey.get(subRel) || manifest.metaByKey.get(baseLower) || {}
        addCandidate(realChild, {
          priority: 0,
          manifestIdx: mIdx,
          label: mMeta.label || '',
          caption: mMeta.caption || '',
          role: mMeta.role || '',
        })
      }
    }
  }

  if (Number.isInteger(num) && num > 0) {
    const cardDirRe = new RegExp(`^(?:k|todo[-_]?|card[-_]?)${num}(?:$|[-_.])`, 'i')
    const cardFileRe = new RegExp(`^(?:k|todo[-_]?|card[-_]?)${num}(?:[-_.]|$)`, 'i')
    let topEntries = []
    try {
      topEntries = readdirSync(realEvidence, { withFileTypes: true })
    } catch {
      topEntries = []
    }
    topEntries.sort((a, b) => naturalCompare(a.name, b.name))
    for (const entry of topEntries) {
      if (!entry.name || entry.name.startsWith('.') || entry.name === 'tmp') continue
      const childAbs = join(realEvidence, entry.name)
      let realChild = ''
      let st
      try {
        lstatSync(childAbs)
        realChild = realpathSync(childAbs)
        if (!realChild.startsWith(realEvidence + sep)) continue
        st = statSync(realChild)
      } catch {
        continue
      }
      if (st.isDirectory() && cardDirRe.test(entry.name)) {
        const manifest = loadEvidenceManifest(realChild, realEvidence)
        walkCardDir(realChild, realChild, manifest, 0)
      } else if (st.isFile() && cardFileRe.test(entry.name) && RASTER_IMAGE_EXT_RE.test(entry.name)) {
        addCandidate(realChild, { priority: 1 })
      }
    }
  }

  // Also check non-deleted raster images under `evidence/` explicitly touched in this card's own diff.
  for (const diffEntry of Array.isArray(todo.diffs) ? todo.diffs : []) {
    if (!diffEntry || typeof diffEntry !== 'object') continue
    if (String(diffEntry.status || '').toUpperCase() === 'D') continue
    const rawPath = String(diffEntry.path || '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
    if (!rawPath.startsWith('evidence/') || rawPath.startsWith('evidence/tmp/')) continue
    if (rawPath.includes('..') || rawPath.includes(':') || !RASTER_IMAGE_EXT_RE.test(rawPath)) continue
    addCandidate(resolve(realRoot, rawPath), { priority: 2 })
  }

  if (found.size === 0) return []

  const sortedCandidates = [...found.values()].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    if (a.manifestIdx !== b.manifestIdx) return a.manifestIdx - b.manifestIdx
    return naturalCompare(a.relPath, b.relPath)
  })

  const allImages = sortedCandidates.map(item => {
    const fileName = basename(item.relPath)
    const entry = {
      kind: 'repo_image',
      projectId: pid,
      ...(SAFE_TODO_ID_RE.test(tid) ? { todoId: tid } : {}),
      path: item.relPath,
      url: buildRepoAssetUrl({ projectId: pid, path: item.relPath, todoId: tid }),
      originalName: fileName,
      source: 'worktree_evidence',
      ...(tid ? { sourceId: tid } : {}),
      ...(item.label ? { label: item.label } : {}),
      ...(item.caption ? { caption: item.caption } : {}),
    }
    const inferredRole = item.role || inferBeforeAfterRole(entry)
    if (inferredRole) entry.role = inferredRole
    return entry
  })

  // Prioritize complete before/after pairs ahead of standalone images before applying `cap`.
  const byPath = new Map(allImages.map(img => [img.path, img]))
  const pairs = pairBeforeAfterImages(allImages, { maxPairs: Math.floor(cap / 2) })
  const prioritized = []
  const pickedPaths = new Set()

  for (const pair of pairs) {
    const bPath = pair.before?.path || ''
    const aPath = pair.after?.path || ''
    const bImg = bPath ? byPath.get(bPath) : null
    const aImg = aPath ? byPath.get(aPath) : null
    if (bImg && aImg && !pickedPaths.has(bPath) && !pickedPaths.has(aPath)) {
      if (prioritized.length + 2 > cap) break
      if (!bImg.role) bImg.role = 'before'
      if (!aImg.role) aImg.role = 'after'
      pickedPaths.add(bPath)
      pickedPaths.add(aPath)
      prioritized.push(bImg, aImg)
    }
  }

  for (const img of allImages) {
    if (prioritized.length >= cap) break
    if (pickedPaths.has(img.path)) continue
    pickedPaths.add(img.path)
    prioritized.push(img)
  }

  return prioritized
}

/**
 * Extracts verified evidence image references (attachments + repo images) exclusively from
 * host-stored records (cards, documents, deliverable, buildChat) AND safe worktree evidence
 * auto-discovery for one task card.
 */
function extractVerifiedImages({
  todo,
  project = null,
  documents = [],
  cards = [],
  attachmentsById = new Map(),
  autoDiscoverWorktree = true,
  forceWorktreeDiscovery = false,
}) {
  const seen = new Map()
  const images = []
  const tid = String(todo?.id || '').trim()

  const addAttachment = (attachmentId, { source, sourceId = '', label = '', caption = '', role = '' }) => {
    if (!SAFE_ATTACHMENT_ID_RE.test(String(attachmentId || ''))) return
    const att = attachmentsById.get(attachmentId)
    if (!att) return
    const mime = String(att.mime || '').split(';')[0].trim().toLowerCase()
    if (!IMAGE_MIME_SET.has(mime)) return
    const key = `att:${attachmentId}`
    const prev = seen.get(key)
    if (prev) {
      if (!prev.label && label) prev.label = label
      if (!prev.caption && caption) prev.caption = caption
      if (!prev.role && role) prev.role = role
      return
    }
    const entry = {
      kind: 'attachment',
      attachmentId: att.id,
      url: attachmentHref(att),
      originalName: att.originalName || '',
      mime,
      width: att.width ?? null,
      height: att.height ?? null,
      source,
      ...(sourceId ? { sourceId } : {}),
      ...(label ? { label } : {}),
      ...(caption ? { caption } : {}),
      ...(role ? { role } : {}),
    }
    seen.set(key, entry)
    images.push(entry)
  }

  const addRepoImage = (projectId, relPath, { source, sourceId = '', label = '', caption = '', role = '' }) => {
    const pid = String(projectId || todo?.projectId || '').trim()
    if (!pid || pid !== todo?.projectId) return
    let decoded = String(relPath || '').trim()
    try { decoded = decodeURIComponent(decoded) } catch { return }
    decoded = decoded.replace(/^\.\//, '')
    if (!decoded || decoded.startsWith('/') || decoded.includes('\\') || decoded.includes('..') || decoded.includes(':') || decoded.includes('\0')) return
    if (!RASTER_IMAGE_EXT_RE.test(decoded)) return
    const key = `repo:${pid}:${decoded}`
    const prev = seen.get(key)
    if (prev) {
      if (!prev.label && label) prev.label = label
      if (!prev.caption && caption) prev.caption = caption
      if (!prev.role && role) prev.role = role
      return
    }
    const effectiveTodoId = SAFE_TODO_ID_RE.test(tid) && isAllowedWorktreeAssetPath(decoded) ? tid : ''
    const entry = {
      kind: 'repo_image',
      projectId: pid,
      ...(effectiveTodoId ? { todoId: effectiveTodoId } : {}),
      path: decoded,
      url: buildRepoAssetUrl({ projectId: pid, path: decoded, todoId: effectiveTodoId }),
      originalName: basename(decoded),
      source,
      ...(sourceId ? { sourceId } : {}),
      ...(label ? { label } : {}),
      ...(caption ? { caption } : {}),
      ...(role ? { role } : {}),
    }
    seen.set(key, entry)
    images.push(entry)
  }

  const scanText = (text, meta) => {
    const blob = String(text || '')
    if (!blob) return
    for (const m of blob.matchAll(EXTRACT_ATTACHMENT_RE)) {
      addAttachment(m[1], meta)
    }
    for (const m of blob.matchAll(EXTRACT_REPO_IMAGE_RE)) {
      addRepoImage(m[1], m[2], meta)
    }
    for (const m of blob.matchAll(EXTRACT_REPO_ASSET_RE)) {
      try {
        const sp = new URLSearchParams(m[1])
        const pid = String(sp.get('projectId') || '').trim()
        const relPath = String(sp.get('path') || '').trim()
        if (pid && relPath) addRepoImage(pid, relPath, meta)
      } catch {
        // Ignore malformed query fragments
      }
    }
  }

  for (const card of cards) {
    for (const ev of Array.isArray(card?.evidence) ? card.evidence : []) {
      if (ev.kind === 'attachment') {
        addAttachment(ev.attachmentId, { source: 'card', sourceId: card.id, label: ev.label || '', caption: ev.caption || '', role: ev.role || '' })
      } else if (ev.kind === 'repo_image') {
        addRepoImage(ev.projectId || card.projectId, ev.path, { source: 'card', sourceId: card.id, label: ev.label || '', caption: ev.caption || '', role: ev.role || '' })
      } else if (ev.kind === 'before_after') {
        if (ev.before?.kind === 'attachment') addAttachment(ev.before.attachmentId, { source: 'card', sourceId: card.id, label: ev.label || '', caption: ev.caption || '', role: 'before' })
        else if (ev.before?.kind === 'repo_image') addRepoImage(ev.before.projectId || card.projectId, ev.before.path, { source: 'card', sourceId: card.id, label: ev.label || '', caption: ev.caption || '', role: 'before' })
        if (ev.after?.kind === 'attachment') addAttachment(ev.after.attachmentId, { source: 'card', sourceId: card.id, label: ev.label || '', caption: ev.caption || '', role: 'after' })
        else if (ev.after?.kind === 'repo_image') addRepoImage(ev.after.projectId || card.projectId, ev.after.path, { source: 'card', sourceId: card.id, label: ev.label || '', caption: ev.caption || '', role: 'after' })
      }
    }
  }

  for (const doc of documents) {
    scanText(doc?.content, { source: 'document', sourceId: doc?.id || '', label: doc?.title || '' })
  }
  if (todo?.deliverable) {
    scanText(JSON.stringify(todo.deliverable), { source: 'deliverable', sourceId: todo.id })
  }
  if (todo?.plan?.text) {
    scanText(todo.plan.text, { source: 'plan', sourceId: todo.id })
  }
  for (const msg of Array.isArray(todo?.buildChat) ? todo.buildChat : []) {
    if (msg?.role === 'run') continue
    scanText(msg?.text, { source: 'chat', sourceId: todo.id })
  }

  const hasLinkedPendingCard = Array.isArray(cards) && cards.some(c => c && (c.kind === 'decision' || c.kind === 'plan' || c.kind === 'delivery'))
  const eligibleForWorktreeDiscovery = Boolean(
    autoDiscoverWorktree
    && (
      forceWorktreeDiscovery
      || todo?.phase === 'review'
      || todo?.phase === 'confirm'
      || todo?.phase === 'done'
      || Boolean(todo?.unreviewedMergeAskSha)
      || isDeployKind(todo?.kind)
      || hasLinkedPendingCard
    ),
  )
  if (eligibleForWorktreeDiscovery) {
    const discovered = discoverWorktreeEvidenceImages({ todo, project, maxImages: MAX_AUTO_DISCOVERED_EVIDENCE_IMAGES })
    let addedFromWorktree = 0
    for (const img of discovered) {
      const key = `repo:${img.projectId}:${img.path}`
      const existing = seen.get(key)
      if (existing) {
        if (!existing.role && img.role) existing.role = img.role
        if (!existing.label && img.label) existing.label = img.label
        if (!existing.caption && img.caption) existing.caption = img.caption
        continue
      }
      if (addedFromWorktree >= MAX_AUTO_DISCOVERED_EVIDENCE_IMAGES) break
      addedFromWorktree += 1
      seen.set(key, img)
      images.push(img)
    }
  }

  return images
}

/**
 * Computes a deterministic content-addressed offerId from host-authoritative delivery facts.
 */
export function computeDeliverySnapshotOfferId(factsCore) {
  const digest = createHash('sha256').update(JSON.stringify(factsCore)).digest('hex').slice(0, 16)
  return `ofr-dlv-${digest}`
}

/**
 * Builds the 100% host-authoritative delivery facts snapshot for a task card from kernel records.
 * Never consumes caller-supplied facts.
 */
export function buildDeliverySnapshot({
  todo,
  project = null,
  documents = [],
  cards = [],
  attachmentsById = new Map(),
  reviewerAgent = null,
  liveBinding = null,
  baseDrift = null,
  now = Date.now(),
} = {}) {
  if (!todo) throw cardSchemaError('buildDeliverySnapshot requires todo')
  const workspace = isWorkspaceProject(project)
  const requiresMerge = !workspace && (isCodeKind(todo.kind) || Boolean(todo.worktreePath) || Boolean(todo.branchName))
  const requireHumanForDeploy = project?.requireHumanForDeploy !== false
  const deployPending = Boolean(isDeployKind(todo.kind) && requireHumanForDeploy && !Number(todo.deployApprovedAt || 0))
  const gateOwner = (isDeployKind(todo.kind) && requireHumanForDeploy) ? 'human' : 'chief'
  const autoMergeAfterReview = Boolean(project?.autoMergeAfterReview)
  const unreviewedMergePending = Boolean(todo.unreviewedMergeAskSha)
  const mergeFailure = pendingMergeFailure(todo)

  // Live vs stored HEAD SHA
  const liveHeadSha = String(liveBinding?.headSha || '')
  const liveClean = liveBinding ? Boolean(liveBinding.clean) : null
  const dirtyFiles = Array.isArray(liveBinding?.dirtyFiles) ? liveBinding.dirtyFiles.slice(0, 20) : []
  const effectiveHeadSha = liveHeadSha || String(todo.mergeCommitSha || todo.reviewSha || todo.testGate?.headSha || '')

  // 1. Test gate authoritative facts (Skipped / !executed NEVER counts as passed!)
  const rawGate = todo.testGate && typeof todo.testGate === 'object' ? todo.testGate : null
  const gateExecuted = Boolean(rawGate?.executed)
  const gateExitCode = gateExecuted && typeof rawGate?.exitCode === 'number' ? rawGate.exitCode : null
  const gatePassed = Boolean(gateExecuted && gateExitCode === 0)
  const gateHeadSha = String(rawGate?.headSha || '')
  const gateHeadMatchesCurrent = liveHeadSha && gateHeadSha ? liveHeadSha === gateHeadSha : null
  const testGate = {
    configured: Boolean(String(project?.testCommand || '').trim()),
    executed: gateExecuted,
    passed: gatePassed,
    exitCode: gateExitCode,
    durationMs: typeof rawGate?.durationMs === 'number' ? rawGate.durationMs : null,
    headSha: gateHeadSha,
    headMatchesCurrent: gateHeadMatchesCurrent,
    summary: clampText(String(rawGate?.summary || ''), 600),
    failureCount: Number(rawGate?.failureCount || 0),
    failures: Array.isArray(rawGate?.failures) ? rawGate.failures.slice(0, 8).map(f => clampText(String(f || ''), 200)) : [],
    aborted: Boolean(rawGate?.aborted),
    timedOut: Boolean(rawGate?.timedOut),
    // #331 what the recorded run covered. `affected`: the pre-review subset; the kernel still owes a full run on the
    // same commit before the merge. `partial`: the testCommand was a selection or preview, which proves nothing about
    // the whole suite. Records without a scope predate the two stages and were full runs.
    scope: gateExecuted ? (rawGate.scope || 'full') : '',
    // #367 test files that really ran, and those that took over an earlier pass on the same inputs.
    ...(rawGate?.testFiles ? { testFiles: rawGate.testFiles } : {}),
    ...(isAffectedGate(rawGate) ? {
      selectedFiles: Number(rawGate.selection?.files || 0),
      totalFiles: Number(rawGate.selection?.total || 0),
      ...(rawGate.selection?.strategy ? { selectionStrategy: rawGate.selection.strategy } : {}),
      ...(rawGate.selection?.tiers ? { selectedTiers: rawGate.selection.tiers } : {}),
      ...(rawGate.selection?.smoke ? { smokeFiles: rawGate.selection.smoke } : {}),
      fullRunBeforeMerge: true,
    } : {}),
  }

  // 2. Independent review authoritative facts
  const rawRev = todo.review && typeof todo.review === 'object' ? todo.review : null
  const reviewSha = String(todo.reviewSha || '')
  const reviewedHeadSha = String(rawRev?.headSha || '')
  const reviewHeadMatchesCurrent = liveHeadSha && reviewSha ? liveHeadSha === reviewSha : null
  const worktreeInvalidatedReview = Boolean(
    rawRev?.verdict === 'APPROVED'
    && reviewSha
    && liveBinding
    && (!liveClean || (liveHeadSha && liveHeadSha !== reviewSha)),
  )
  const reviewStale = Boolean(rawRev?.stale || worktreeInvalidatedReview)
  const reviewStaleReason = rawRev?.staleReason
    || (worktreeInvalidatedReview
      ? (!liveHeadSha ? '工作树状态不可读' : !liveClean ? '审查后工作树存在未提交改动' : '审查后工作树 HEAD 已变化')
      : '')
  const reviewApproved = Boolean(
    rawRev?.verdict === 'APPROVED'
    && Boolean(reviewSha)
    && !reviewStale
    && reviewHeadMatchesCurrent !== false,
  )
  const review = {
    present: Boolean(rawRev),
    verdict: String(rawRev?.verdict || ''),
    approved: reviewApproved,
    reviewSha,
    reviewedHeadSha,
    headMatchesCurrent: reviewHeadMatchesCurrent,
    stale: reviewStale,
    staleReason: reviewStaleReason,
    reviewerAgentId: String(rawRev?.reviewerAgentId || todo.reviewerAgentId || ''),
    reviewerAgentName: String(reviewerAgent?.name || ''),
    reviewerModel: String(rawRev?.reviewerModel || ''),
    reviewedAt: Number(rawRev?.reviewedAt || 0),
    summary: clampText(String(rawRev?.summary || ''), 600),
  }

  // 3. Diff stats (total + non-generated stripped)
  const diffList = Array.isArray(todo.diffs) ? todo.diffs : []
  let generatedFiles = 0
  let nonGeneratedFiles = 0
  let nonGeneratedAdditions = 0
  let nonGeneratedDeletions = 0
  for (const entry of diffList) {
    if (!entry || typeof entry !== 'object') continue
    const generated = Boolean(entry.generated || isGeneratedDiff(entry.path, entry.hunk))
    if (generated) {
      generatedFiles += 1
    } else {
      nonGeneratedFiles += 1
      nonGeneratedAdditions += Number(entry.additions || 0)
      nonGeneratedDeletions += Number(entry.deletions || 0)
    }
  }
  const rawStat = todo.diffStat && typeof todo.diffStat === 'object' ? todo.diffStat : {}
  const totalFiles = Number(rawStat.files ?? diffList.length ?? 0)
  const totalAdditions = Number(rawStat.additions ?? diffList.reduce((acc, d) => acc + Number(d?.additions || 0), 0))
  const totalDeletions = Number(rawStat.deletions ?? diffList.reduce((acc, d) => acc + Number(d?.deletions || 0), 0))
  const diff = {
    files: totalFiles,
    additions: totalAdditions,
    deletions: totalDeletions,
    generatedFiles,
    nonGeneratedFiles: diffList.length ? nonGeneratedFiles : totalFiles,
    nonGeneratedAdditions: diffList.length ? nonGeneratedAdditions : totalAdditions,
    nonGeneratedDeletions: diffList.length ? nonGeneratedDeletions : totalDeletions,
    headSha: effectiveHeadSha,
    worktreeClean: liveClean,
    dirtyFiles,
    baseDrift: baseDrift || null,
  }

  // 4. Authoritative Evidence (documents + verified images)
  const docSummaries = (Array.isArray(documents) ? documents : []).map(doc => ({
    documentId: doc.id,
    title: doc.title,
    kind: doc.kind || 'note',
    url: documentUrl(doc.id),
    charCount: String(doc.content || '').length,
    createdAt: Number(doc.createdAt || 0),
    updatedAt: Number(doc.updatedAt || 0),
  }))
  const images = extractVerifiedImages({ todo, project, documents, cards, attachmentsById })
  const hasVisualEvidence = images.length > 0
  const uiChangedPaths = extractUiChangedPaths(diffList)
  const hasUiChanges = uiChangedPaths.length > 0
  // #262: UI confirmation blocking is strictly opt-in via project policy (`requireUiConfirm`, default false).
  // Neither UI file changes nor visual evidence block auto-merge by default; when explicitly opted in,
  // ONLY genuine UI source changes (`hasUiChanges`) require confirmation, and rework touching only non-UI
  // files (`liveBinding.uiChangedSinceConfirm === false`) preserves prior confirmation.
  const requireUiConfirm = Boolean(project?.requireUiConfirm)
  const uiConfirmedAt = Number(todo.uiConfirmedAt || 0)
  const uiConfirmedSha = String(todo.uiConfirmedSha || '')
  const uiChangedSinceConfirm = liveBinding && typeof liveBinding.uiChangedSinceConfirm === 'boolean'
    ? liveBinding.uiChangedSinceConfirm
    : null
  const uiConfirmed = requiresMerge
    ? Boolean(
        uiConfirmedAt > 0
        && uiConfirmedSha
        && effectiveHeadSha
        && liveClean !== false
        && (uiConfirmedSha === effectiveHeadSha || uiChangedSinceConfirm === false),
      )
    : Boolean(uiConfirmedAt > 0)
  const uiConfirmPending = Boolean(todo.phase === 'review' && requireUiConfirm && hasUiChanges && !uiConfirmed)

  // 5. Delivery state classification & readiness blockers
  const reasons = []
  if (todo.phase === 'done') reasons.push('completed')
  if (deployPending) reasons.push('deploy_redline')
  if (unreviewedMergePending) reasons.push('unreviewed_merge')
  if (todo.phase === 'review') {
    if (uiConfirmPending) reasons.push('ui_confirmation')
    if (requiresMerge && !autoMergeAfterReview) reasons.push('manual_merge')
    if (!requiresMerge && !deployPending) reasons.push('ready_to_complete')
  }

  // #331 readiness is the merge guard's own judgement (mergeEligibility), asked for the user this card is shown to: a
  // click on the merge confirms the UI, a missing review still blocks. The snapshot may be stricter than the guard
  // (SNAPSHOT_BLOCKERS), never more lenient.
  const mergeVerdict = requiresMerge && todo.phase !== 'done'
    ? mergeEligibility({
        gate: rawGate,
        testCommand: project?.testCommand,
        headSha: liveBinding ? liveHeadSha : null,
        clean: liveClean,
        dirtyCount: Number(liveBinding?.dirtyCount ?? dirtyFiles.length),
        baseBranch: todo.baseBranch || project?.defaultBranch || 'main',
        baseTip: String(baseDrift?.baseTipSha || ''),
        review: rawRev,
        reviewSha,
        deployPending,
        uiConfirmPending,
        caller: 'user',
      })
    : null
  const blockingReasons = mergeVerdict ? snapshotBlockers(mergeVerdict) : []
  if (!mergeVerdict && deployPending) blockingReasons.push('deploy_redline_pending')
  if (!requiresMerge && todo.phase === 'review' && todo.deliverable && todo.deliverable.delivered === false) {
    blockingReasons.push('deliverable_insufficient')
  }
  const testCommandBlockers = blockingReasons.filter(reason => reason.startsWith('test_command_'))

  const readyToMerge = Boolean(
    todo.phase === 'review'
    && mergeVerdict
    && (mergeVerdict.ok || mergeVerdict.needsFullRun)
    && !blockingReasons.length,
  )
  const readyToComplete = Boolean(
    todo.phase === 'review'
    && !requiresMerge
    && !deployPending
    && (!todo.deliverable || todo.deliverable.delivered !== false),
  )

  const eligible = Boolean(todo.phase === 'review' || todo.phase === 'done' || deployPending || unreviewedMergePending)

  const availableActions = []
  if (deployPending) availableActions.push('approve_deploy')
  if (todo.phase === 'review') {
    if (requiresMerge) {
      if (uiConfirmPending && !review.approved && !deployPending) {
        availableActions.push('confirm_ui')
      }
      if (!deployPending) {
        availableActions.push('approve_merge')
      }
      if (!review.approved) availableActions.push('run_review')
    } else if (!deployPending) {
      availableActions.push('complete')
    }
    availableActions.push('request_changes')
  }

  const linkedCards = (Array.isArray(cards) ? cards : []).map(c => ({
    id: c.id,
    lifecycleId: c.lifecycleId,
    offerId: c.offerId,
    revision: c.revision,
    kind: c.kind,
    status: c.status,
    title: c.title,
    updatedAt: c.updatedAt,
  }))

  const snapshotOfferId = computeDeliverySnapshotOfferId({
    todoId: todo.id,
    phase: todo.phase,
    mergeCommitSha: todo.mergeCommitSha || '',
    deployApprovedAt: Number(todo.deployApprovedAt || 0),
    requireUiConfirm,
    uiConfirmedAt,
    uiConfirmedSha,
    uiConfirmed,
    uiConfirmPending,
    hasUiChanges,
    unreviewedMergeAskSha: todo.unreviewedMergeAskSha || '',
    ...(mergeFailure ? { mergeFailure } : {}),
    deliverableDelivered: todo.deliverable ? Boolean(todo.deliverable.delivered) : null,
    headSha: effectiveHeadSha,
    worktreeClean: liveClean,
    gateExecuted: testGate.executed,
    gateExitCode: testGate.exitCode,
    gateHeadSha: testGate.headSha,
    ...(testGate.scope && testGate.scope !== 'full' ? { gateScope: testGate.scope } : {}),
    ...(testCommandBlockers.length ? { testCommandBlockers } : {}),
    reviewVerdict: review.verdict,
    reviewSha: review.reviewSha,
    reviewStale: review.stale,
    diffFiles: diff.files,
    diffAdditions: diff.additions,
    diffDeletions: diff.deletions,
    docIds: [...docSummaries.map(d => d.documentId)].sort(),
    imageUrls: [...images.map(img => img.url)].sort(),
  })

  return {
    schemaVersion: CARD_SCHEMA_VERSION,
    snapshotOfferId,
    capturedAt: Number(now || Date.now()),
    todo: {
      id: todo.id,
      number: Number(todo.number || 0),
      title: todo.title || '',
      kind: todo.kind || 'code',
      phase: todo.phase || 'todo',
      projectId: todo.projectId || '',
      projectName: project ? (project.displayName || project.name || '') : '',
      projectMode: workspace ? 'workspace' : (project?.mode || 'repo'),
      topicId: todo.topicId || '',
      branchName: todo.branchName || '',
      baseBranch: todo.baseBranch || project?.defaultBranch || 'main',
      baseSha: todo.baseSha || '',
      reviewSha,
      mergeCommitSha: todo.mergeCommitSha || '',
      uiConfirmedAt,
      uiConfirmedSha,
      archived: Boolean(todo.archived),
      reworkCount: Number(todo.reworkCount || 0),
      failedCount: Number(todo.failedCount || 0),
      createdAt: Number(todo.createdAt || 0),
      updatedAt: Number(todo.updatedAt || 0),
    },
    deliveryState: {
      eligible,
      reasons,
      gateOwner,
      autoMergeAfterReview,
      requireHumanForDeploy,
      requireUiConfirm,
      deployApprovedAt: Number(todo.deployApprovedAt || 0),
      deployPending,
      unreviewedMergePending,
      requiresMerge,
      hasVisualEvidence,
      hasUiChanges,
      uiChangedPaths: uiChangedPaths.slice(0, 12),
      uiConfirmedAt,
      uiConfirmedSha,
      uiConfirmed,
      uiConfirmPending,
      readyToMerge,
      readyToComplete,
      blockingReasons,
      ...(mergeFailure ? { mergeFailure: { ...mergeFailure, message: clampText(mergeFailure.message, 400) } } : {}),
      ...(mergeVerdict ? {
        mergeCheck: {
          ok: mergeVerdict.ok,
          reasonCode: mergeVerdict.reasonCode,
          message: mergeVerdict.message,
          needsFullRun: mergeVerdict.needsFullRun,
        },
      } : {}),
    },
    testGate,
    review,
    diff,
    evidence: {
      images,
      documents: docSummaries,
    },
    deliverable: todo.deliverable
      ? {
          delivered: Boolean(todo.deliverable.delivered),
          reason: String(todo.deliverable.reason || ''),
          workspaceDir: String(todo.deliverable.workspaceDir || ''),
        }
      : null,
    acceptance: Array.isArray(todo.acceptance) ? todo.acceptance : [],
    cards: linkedCards,
    availableActions,
  }
}

function formatDurationShort(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n < 0) return ''
  if (n < 1000) return `${Math.round(n)}ms`
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`
  return `${(n / 60_000).toFixed(1)}m`
}

// Why a merge stays refused even with the user's go-ahead for a missing review ('' = the go-ahead is enough).
function unreviewedMergeRefusal(check) {
  if (!check?.message || check.needsFullRun || String(check.reasonCode || '').startsWith('review_')) return ''
  return check.message
}

/**
 * The gate of a task that a delivery card decides: 'deploy' | 'unreviewed_merge' | 'ui' | 'merge' | 'merge_failed' |
 * 'complete', '' when there is none. Without `onDemand` only gates that nobody but the user can pass count, so ordinary
 * cards in review do not flood the desk. `onDemand` (#350) adds the ones the user may pass without being asked: a merge
 * without a review, a merge ahead of the auto-merge, accepting a delivery.
 */
export function resolveDeliveryGate({ todo, snapshot, onDemand = false }) {
  if (!todo || !snapshot || todo.phase === 'done' || todo.phase === 'closed') return ''
  const ds = snapshot.deliveryState || {}
  const approved = Boolean(snapshot.review?.approved)
  if (ds.deployPending) return 'deploy'
  if (ds.unreviewedMergePending && !approved) return 'unreviewed_merge'
  if (todo.phase === 'failed') return ds.mergeFailure ? 'merge_failed' : ''
  if (todo.phase !== 'review') return ''
  if (ds.uiConfirmPending) return 'ui'
  const accept = ds.requiresMerge ? 'merge' : 'complete'
  if (ds.autoMergeAfterReview && ds.mergeFailure) return ds.requiresMerge ? 'merge_failed' : accept
  if (approved && !ds.autoMergeAfterReview) return accept
  if (!onDemand) return ''
  return approved || !ds.requiresMerge ? accept : 'unreviewed_merge'
}

/** What the task waits for the user with, for the pages: 'question' | 'plan' | a delivery gate | ''. No Git access. */
export function resolveUserGate({ todo, project = null }) {
  if (!todo) return ''
  if (todo.phase === 'confirm') {
    if (todo.question && !todo.question.answeredAt) return 'question'
    if (todo.plan) return 'plan'
  }
  return resolveDeliveryGate({ todo, snapshot: buildDeliverySnapshot({ todo, project }), onDemand: true })
}

/**
 * Pure declarative synthesis of a pending-approval delivery card from host-authoritative snapshot (D3A / #255).
 * Returns null if the task card does not currently require human approval on the deck (see resolveDeliveryGate).
 */
export function buildAutoDeliveryCardSpec({ todo, project = null, snapshot, onDemand = false }) {
  const userGate = resolveDeliveryGate({ todo, snapshot, onDemand })
  if (!userGate) return null
  const ds = snapshot.deliveryState || {}
  const gate = snapshot.testGate || {}
  const rev = snapshot.review || {}
  const diff = snapshot.diff || {}
  const images = Array.isArray(snapshot.evidence?.images) ? snapshot.evidence.images : []
  const numTag = todo.number ? `#${todo.number} ` : ''
  const projName = project ? (project.displayName || project.name || '') : (snapshot.todo?.projectName || '')

  const autoEvidence = buildAutoVisualEvidence(images)
  const pairedEvidence = autoEvidence.filter(e => e.kind === 'before_after')

  let titlePrefix = '待拍板交付'
  let summary = ''
  const actions = []
  const bodyLines = []

  if (userGate === 'deploy') {
    titlePrefix = '部署放行确认'
    summary = todo.phase === 'review'
      ? '部署任务已产出报告并受部署人工红线保护，需由你确认放行后方可收口。'
      : '部署任务受部署人工红线保护，需由你人工确认放行后才能执行或收口。'
    actions.push({ id: 'approve_deploy' })
    if (todo.phase === 'review') actions.push({ id: 'request_changes' })
    bodyLines.push('### 为什么需要你拍板')
    bodyLines.push('- **部署人工红线（`requireHumanForDeploy`）**：该任务属于 `deploy` 类型，须由人类用户显式放行，总管与自动合入均不可绕过。')
    if (todo.deliverable?.text) {
      bodyLines.push('')
      bodyLines.push('### 部署报告摘要')
      bodyLines.push(clampText(todo.deliverable.text, 2400))
    }
  } else if (userGate === 'unreviewed_merge') {
    titlePrefix = '未审合入确认'
    const shortSha = String(diff.headSha || todo.unreviewedMergeAskSha || '').slice(0, 8) || '未知'
    summary = `分支 ${todo.branchName || ''}（${shortSha}）尚未通过独立审查（APPROVED），按 confirmUnreviewedMerge 安全阀需由你再次确认后方可合入。`
    actions.push({ id: 'approve_merge' }, { id: 'request_changes' })
    bodyLines.push('### 为什么需要你拍板')
    bodyLines.push('- **未审合入安全阀（`confirmUnreviewedMerge`）**：当前代码尚未获得独立审查 `APPROVED` 裁决，请核对下方宿主权威事实条与改动范围后决定是否放行未审合入，或要求先补审查/修改。')
    if (rev.verdict === 'CHANGES_REQUESTED') bodyLines.push('- **最近一次独立审查要求修改**：合入前请先看审查意见。')
    const refusal = unreviewedMergeRefusal(ds.mergeCheck)
    if (refusal) bodyLines.push(`- **暂时不能合入**：${refusal}`)
  } else if (userGate === 'ui') {
    titlePrefix = rev.approved ? 'UI 确认与合入' : 'UI 改动待确认'
    if (ds.requiresMerge) {
      if (rev.approved) {
        summary = '项目已开启 UI 人工确认且检测到 UI 源码改动，独立审查已通过；请核对渲染效果后拍板合入。'
        actions.push({ id: 'approve_merge', label: '确认 UI 并合入' }, { id: 'request_changes' })
      } else {
        summary = '构建与门禁已完成，项目已开启 UI 人工确认且检测到 UI 源码改动；请先确认渲染效果，拍板后自动送交独立审查。'
        actions.push({ id: 'confirm_ui' }, { id: 'request_changes' })
      }
    } else {
      summary = '项目已开启 UI 人工确认且检测到 UI 改动，请核对呈现效果后确认完成或要求修改。'
      actions.push({ id: 'complete' }, { id: 'request_changes' })
    }
    bodyLines.push('### 为什么需要你拍板')
    if (ds.uiChangedPaths?.length) {
      bodyLines.push(`- **项目开启 UI 确认策略（\`requireUiConfirm = true\`）且修改了 UI 源码（${ds.uiChangedPaths.length} 个文件）**：${ds.uiChangedPaths.map(p => `\`${p}\``).join('、')}`)
    }
    if (ds.hasVisualEvidence) {
      const pairNote = pairedEvidence.length > 0 ? `${pairedEvidence.length} 组改前/改后对比图（共 ${images.length} 张）` : `${images.length} 张视觉证据/图示`
      bodyLines.push(`- **已附宿主机核验视觉证据**：${pairNote}，已在首屏对比区挂载，请核对效果后拍板。`)
    } else if (ds.hasUiChanges) {
      bodyLines.push('- **视觉对比证据待补齐**：当前尚未检测到渲染对比图或图示，请要求主程或总管补齐改前/改后对比图后再确认。')
    }
    if (!rev.approved && ds.requiresMerge) {
      bodyLines.push('- **后续流程**：确认 UI 后将驱动独立审查官执行只读审查（不跳过审查与门禁）。')
    }
  } else if (userGate === 'merge' || userGate === 'merge_failed') {
    const base = todo.baseBranch || 'main'
    const approvedNote = `独立审查已通过（APPROVED${rev.reviewSha ? ` · ${rev.reviewSha.slice(0, 8)}` : ''}）`
    if (userGate === 'merge_failed') {
      titlePrefix = ds.autoMergeAfterReview ? '自动合入未完成' : '合入未完成'
      summary = `${rev.approved ? `${approvedNote}，但` : ''}合入 ${base} 没有完成，请决定重新合入，或退回修改。`
      actions.push({ id: 'approve_merge', label: '重新合入' }, { id: 'request_changes' })
      bodyLines.push('### 为什么需要你拍板')
      bodyLines.push(`- **没有合入的原因**：${ds.mergeFailure.message || '内核没有记录原因'}`)
      if (!rev.approved) bodyLines.push('- **当前提交尚未通过独立审查**，未审合入需要再次确认。')
      if (ds.mergeFailure.stage === 'failed') bodyLines.push('- **重新合入会再跑一遍合入检查**：原因没有消除时会再次失败；代码冲突或测试失败请选择要求修改。')
    } else {
      titlePrefix = '待手动合入'
      summary = ds.autoMergeAfterReview
        ? `${approvedNote}，自动合入还没有执行，你可以现在就合入 ${base}。`
        : `${approvedNote}，当前项目已关闭自动合入，请拍板是否合入 ${base}。`
      actions.push({ id: 'approve_merge' }, { id: 'request_changes' })
      bodyLines.push('### 为什么需要你拍板')
      bodyLines.push(ds.autoMergeAfterReview
        ? `- **由你提前合入**：测试门禁与独立审查均已留痕，确认后合入 \`${base}\`。`
        : `- **项目关闭自动合入（\`autoMergeAfterReview = false\`）**：测试门禁与独立审查均已留痕，等待你一键确认合入 \`${base}\`。`)
    }
    const check = ds.mergeCheck || {}
    if (ds.readyToMerge && check.needsFullRun) {
      bodyLines.push(`- **确认后先补跑全量测试**：${check.message}。全量通过后自动合入，失败则不合入并转回修复。`)
    } else if (check.needsFullRun) {
      bodyLines.push(`- **旧的门禁结果不能用于合入**：${check.message}。发起合入后，内核先补跑全量，通过后才合入。`)
    } else if (check.message) {
      bodyLines.push(`- **暂时不能合入**：${check.message}`)
    }
  } else {
    titlePrefix = '待验收完成'
    summary = !rev.approved
      ? '任务已交付，等你验收。确认完成后任务收口，需要补充就要求修改。'
      : ds.mergeFailure
        ? '独立审查已通过，但自动收口没有完成，请确认是否验收完成。'
        : ds.autoMergeAfterReview
          ? '独立审查已通过，自动收口还没有执行，你可以现在就验收完成。'
          : '独立审查已通过，当前项目关闭自动收口，请确认是否验收完成。'
    actions.push({ id: 'complete' }, { id: 'request_changes' })
    bodyLines.push('### 为什么需要你拍板')
    bodyLines.push(rev.approved
      ? '- 独立审查已通过，请核对下方权威事实与交付物后确认完成。'
      : '- 这类任务没有代码要合入，由你核对交付内容后确认完成。')
    if (rev.approved && ds.mergeFailure) bodyLines.push(`- **没有自动收口的原因**：${ds.mergeFailure.message || '内核没有记录原因'}`)
    if (todo.deliverable?.delivered === false) {
      bodyLines.push(`- **暂时不能验收**：交付内容还不完整${todo.deliverable.reason ? `（${todo.deliverable.reason}）` : ''}，请要求补充。`)
    }
    if (!rev.approved && todo.deliverable?.text) {
      bodyLines.push('')
      bodyLines.push('### 交付内容摘要')
      bodyLines.push(clampText(todo.deliverable.text, 2400))
    }
  }

  bodyLines.push('')
  bodyLines.push('### 宿主实证要点')
  if (projName) bodyLines.push(`- 项目：${projName}${todo.branchName ? ` · 分支 \`${todo.branchName}\` → \`${todo.baseBranch || 'main'}\`` : ''}`)
  if (gate.configured) {
    const dur = gate.durationMs != null ? `，耗时 ${formatDurationShort(gate.durationMs)}` : ''
    const range = gate.fullRunBeforeMerge
      ? `，受影响的测试 ${selectionScale({ files: gate.selectedFiles, total: gate.totalFiles, tiers: gate.selectedTiers, smoke: gate.smokeFiles })}，合入前补跑全量`
      : (gate.scope === 'partial' ? '，执行的是选测或预览命令，不算全量' : '')
    bodyLines.push(`- 测试门禁：${gate.passed ? `通过（rc=0${dur}${range}）` : gate.executed ? `失败（rc=${gate.exitCode}）` : '未执行 / Skipped（不算通过）'}`)
  }
  if (rev.present) {
    bodyLines.push(`- 独立审查：${rev.verdict || '未知'}${rev.reviewSha ? `（绑定 SHA \`${rev.reviewSha.slice(0, 8)}\`）` : ''}${rev.stale ? ` · 已失效：${rev.staleReason || '工作树已变动'}` : ''}`)
  } else if (ds.requiresMerge) {
    bodyLines.push('- 独立审查：待发起')
  }
  if (diff.files > 0) {
    bodyLines.push(`- 变更统计：${diff.nonGeneratedFiles} 个核心文件（+${diff.nonGeneratedAdditions} / -${diff.nonGeneratedDeletions}）${diff.generatedFiles > 0 ? `，已剥离 ${diff.generatedFiles} 个生成文件` : ''}`)
  }
  if (rev.summary) {
    bodyLines.push('')
    bodyLines.push('### 审查摘要')
    bodyLines.push(clampText(rev.summary, 800))
  }

  return {
    kind: 'delivery',
    title: clampText(`${titlePrefix}：${numTag}${todo.title}`, MAX_CARD_TITLE_CHARS),
    summary: clampText(summary, MAX_CARD_SUMMARY_CHARS),
    body: clampText(bodyLines.join('\n'), MAX_CARD_BODY_CHARS),
    actions,
    evidence: autoEvidence,
  }
}

/**
 * Pure declarative synthesis of a non-blocking read-only result summary card after autoMergeAfterReview succeeds.
 */
export function buildAutoMergedSummaryCardSpec({ todo, project = null, snapshot, mergeRes = null }) {
  if (!todo || !snapshot) return null
  const numTag = todo.number ? `#${todo.number} ` : ''
  const projName = project ? (project.displayName || project.name || '') : (snapshot.todo?.projectName || '')
  const mergeSha = String(mergeRes?.mergeCommitSha || todo.mergeCommitSha || snapshot.todo?.mergeCommitSha || '')
  const baseBranch = String(mergeRes?.baseBranch || todo.baseBranch || project?.defaultBranch || 'main')
  const gate = snapshot.testGate || {}
  const rev = snapshot.review || {}
  const diff = snapshot.diff || {}
  const images = Array.isArray(snapshot.evidence?.images) ? snapshot.evidence.images : []
  const autoEvidence = buildAutoVisualEvidence(images)
  const isMerged = Boolean(mergeSha)

  const gateBrief = gate.passed
    ? `门禁 rc=0${gate.durationMs != null ? ` (${formatDurationShort(gate.durationMs)})` : ''}`
    : (gate.configured ? '门禁未通过' : '未配置门禁')
  const revBrief = rev.verdict ? `审查 ${rev.verdict}${rev.reviewSha ? ` (${rev.reviewSha.slice(0, 8)})` : ''}` : ''
  const diffBrief = diff.files > 0
    ? `${diff.nonGeneratedFiles} 文件 (+${diff.nonGeneratedAdditions}/-${diff.nonGeneratedDeletions})`
    : ''

  const title = clampText(
    `${isMerged ? '自动合入摘要' : '自动验收摘要'}：${numTag}${todo.title}`,
    MAX_CARD_TITLE_CHARS,
  )
  const summary = clampText(
    [
      isMerged ? `已无打扰自动合入 ${baseBranch}（${mergeSha.slice(0, 8)}）` : '已无打扰自动验收完成',
      gateBrief,
      revBrief,
      diffBrief,
    ].filter(Boolean).join(' · '),
    MAX_CARD_SUMMARY_CHARS,
  )

  const lines = [
    '### 自动合入只读结果摘要（不阻断）',
    ...(projName ? [`- **项目**：${projName}`] : []),
    ...(isMerged ? [`- **合并目标**：\`${baseBranch}\` · 提交 \`${mergeSha}\``] : ['- **收口模式**：非 Git / Workspace 自动验收完成']),
    `- **确定性门禁**：${gateBrief}`,
    ...(rev.present ? [`- **独立审查**：${rev.verdict}${rev.reviewSha ? ` · reviewSha \`${rev.reviewSha.slice(0, 8)}\`` : ''}${rev.reviewerAgentName ? ` · 审查官 ${rev.reviewerAgentName}` : ''}${rev.reviewerModel ? ` (${rev.reviewerModel})` : ''}`] : []),
    ...(diff.files > 0 ? [`- **变更规模**：${diff.nonGeneratedFiles} 个核心文件（+${diff.nonGeneratedAdditions} / -${diff.nonGeneratedDeletions}）${diff.generatedFiles > 0 ? `，已剥离 ${diff.generatedFiles} 个生成文件` : ''}`] : []),
  ]
  if (rev.summary) {
    lines.push('', '### 独立审查结论', clampText(rev.summary, 1000))
  }

  return {
    kind: 'note',
    title,
    summary,
    body: clampText(lines.join('\n'), MAX_CARD_BODY_CHARS),
    actions: [{ id: 'acknowledge' }],
    evidence: autoEvidence,
  }
}

/**
 * Pure declarative synthesis of a `plan` card when `PLAN_READY` parks a task in `confirm`.
 * Auto-mounts verified diagrams / before-after comparisons from the task snapshot so plans open visual-first.
 */
export function buildAutoPlanCardSpec({ todo, project = null, snapshot = null }) {
  if (!todo) return null
  const numTag = todo.number ? `#${todo.number} ` : ''
  const projName = project ? (project.displayName || project.name || '') : ''
  const planText = String(todo.plan?.text || '').trim()
  const images = Array.isArray(snapshot?.evidence?.images) ? snapshot.evidence.images : []
  const autoEvidence = buildAutoVisualEvidence(images)
  return {
    kind: 'plan',
    title: clampText(`方案确认：${numTag}${todo.title}`, MAX_CARD_TITLE_CHARS),
    summary: clampText(
      `${projName ? `[${projName}] ` : ''}实施方案已就绪；可直接确认并按方案执行，或点击 Critique 发起独立方案批判后再决定。`,
      MAX_CARD_SUMMARY_CHARS,
    ),
    body: clampText(planText || '（实施方案正文为空，请在任务详情核对）', MAX_CARD_BODY_CHARS),
    actions: [{ id: 'confirm_plan' }, { id: 'request_changes' }],
    evidence: autoEvidence,
  }
}

/**
 * Builds the read-only Plan Critique prompt (isolated from builder chat history; sees only original spec + proposed plan + optional user focus).
 */
export function buildPlanCritiquePrompt({ todo, card, focus = '' } = {}) {
  const cleanFocus = clampText(String(focus || '').trim(), 1200)
  const numTag = todo?.number ? `#${todo.number} ` : ''
  const planBody = String(card?.body || todo?.plan?.text || '').trim()
  const lines = [
    `请以只读独立评审视角，对以下实施方案执行方案批判（Plan Critique）。请勿修改任何代码文件，仅基于任务规格与方案正文给出锋利、具体、可落地的批判意见。`,
    '',
    `## 任务目标`,
    `- 卡片：${numTag}${todo?.title || card?.title || ''}`,
    ...(todo?.spec ? [`- 原始规格：\n${clampText(todo.spec, 4000)}`] : []),
    ...(Array.isArray(todo?.acceptance) && todo.acceptance.length
      ? [`- 验收清单：\n${todo.acceptance.map((a, i) => `  ${i + 1}. ${typeof a === 'string' ? a : (a?.text || a?.label || JSON.stringify(a))}`).join('\n')}`]
      : []),
    '',
    `## 待批判方案正文`,
    clampText(planBody || '（方案正文为空）', 10_000),
    '',
    `## 请重点批判以下 4 个维度`,
    '1. **目标对齐与范围边界**：方案是否完整覆盖验收清单，有无遗漏或顺手越界重构？',
    '2. **安全红线与失败路径**：权限校验、并发/竞态、陈旧状态、回滚/重启恢复是否存在漏洞？',
    '3. **简洁性与架构取舍**：是否存在影子双轨、过度设计或本可复用既有原语却另起炉灶？',
    '4. **验证与测试闭环**：测试计划是否能真正证伪关键不变量？',
  ]
  if (cleanFocus) {
    lines.push('', `## 用户特别关注的问题`, cleanFocus)
  }
  lines.push('', '请先用 1 句话给出总体判断（可执行 / 建议补充后再执行 / 存在阻断缺陷），再分条列出具体修订建议（阻断项请标 `[BLOCKER]`）。')
  return lines.join('\n')
}

/**
 * Idempotently replaces or appends the Plan Critique section at the end of a `plan` card body.
 */
export function appendPlanCritiqueSection(body = '', critiqueText = '', reviewerLabel = '') {
  const cleanCritique = clampText(String(critiqueText || '').trim(), 6000)
  if (!cleanCritique) return clampText(String(body || ''), MAX_CARD_BODY_CHARS)
  const rawBody = String(body || '')
  const markerIdx = rawBody.indexOf(`\n\n${PLAN_CRITIQUE_HEADING}`)
  const baseBody = (markerIdx >= 0 ? rawBody.slice(0, markerIdx) : (rawBody.startsWith(PLAN_CRITIQUE_HEADING) ? '' : rawBody)).trimEnd()
  const header = reviewerLabel ? `${PLAN_CRITIQUE_HEADING} · ${reviewerLabel}` : PLAN_CRITIQUE_HEADING
  const section = `${header}\n\n${cleanCritique}`
  const combined = baseBody ? `${baseBody}\n\n${section}` : section
  return clampText(combined, MAX_CARD_BODY_CHARS)
}
