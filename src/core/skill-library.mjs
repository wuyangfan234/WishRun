// Global (cross-project) skill library for infinite-code (#66). Zero external dependencies.
//
// Layout, all under `<dataDir>/skills/`:
//   <name>/SKILL.md              skill body (frontmatter `name` / `description` + markdown)
//   <name>/meta.json             { status, projectId, sourceTodoId, authorAgentId, createdAt, updatedAt,
//                                  description, sha256, approvedSha256, reviewedAt }
//   .inbox/<todoId>/<name>/SKILL.md
//                                drop zone for workers on cards without a git worktree; ingested as
//                                `pending` (never approved) by `ingestInbox`.
//
// Only `approved` skills whose SKILL.md still hashes to the approved content reach prompts: editing an
// approved file on disk silently drops it back to pending until it is reviewed again.
import { createHash } from 'node:crypto'
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { join, resolve, sep } from 'node:path'

export const GLOBAL_SKILLS_DIRNAME = 'skills'
export const GLOBAL_SKILL_INBOX_DIRNAME = '.inbox'
export const GLOBAL_SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]*$/
export const GLOBAL_SKILL_NAME_MAX = 64
export const GLOBAL_SKILL_MAX_BYTES = 64 * 1024
export const GLOBAL_SKILL_LIST_MAX = 200
export const GLOBAL_SKILL_INDEX_MAX_CHARS = 1200
export const GLOBAL_SKILL_DESCRIPTION_MAX_CHARS = 200
export const GLOBAL_SKILL_STATUSES = Object.freeze(['pending', 'approved', 'rejected'])
export const GLOBAL_SKILL_INDEX_HEADING = 'Global Skills（全局技能库，已审核，跨项目生效，index only）:'

const TODO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/
const HEAD_BYTES = 4096

export function isValidGlobalSkillName(name) {
  const n = String(name ?? '')
  return n.length > 0 && n.length <= GLOBAL_SKILL_NAME_MAX && GLOBAL_SKILL_NAME_RE.test(n)
}

function assertName(name) {
  if (!isValidGlobalSkillName(name)) {
    throw new Error(`非法技能名称「${String(name ?? '').slice(0, 80)}」：仅允许 ^[a-z0-9][a-z0-9-]*$，长度 ≤ ${GLOBAL_SKILL_NAME_MAX}`)
  }
  return String(name)
}

const sha256 = text => createHash('sha256').update(String(text), 'utf8').digest('hex')
const oneLine = v => String(v ?? '').replace(/\s+/g, ' ').trim()

/** `name` / `description` from a SKILL.md frontmatter block (same grammar as skill-ledger). */
export function parseGlobalSkillFrontmatter(text) {
  const m = String(text || '').replace(/^\uFEFF/, '').slice(0, HEAD_BYTES).match(/^---\r?\n([\s\S]*?)\r?\n---/)
  const fields = {}
  for (const line of (m ? m[1] : '').split(/\r?\n/)) {
    const kv = line.match(/^(name|description)\s*:\s*(.*)$/)
    if (kv) fields[kv[1]] = kv[2].trim().replace(/^(['"])(.*)\1$/, '$2')
  }
  return { fields, hasFrontmatter: Boolean(m) }
}

function readHead(filePath, maxBytes) {
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(maxBytes)
    const n = readSync(fd, buf, 0, maxBytes, 0)
    return buf.subarray(0, n).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/** A plain, non-symlink directory (lstat). */
function isRealDir(p) {
  try {
    const st = lstatSync(p)
    return st.isDirectory() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

function isRealFile(p) {
  try {
    const st = lstatSync(p)
    return st.isFile() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

function writeAtomic(filePath, text) {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, text, { mode: 0o600 })
  renameSync(tmp, filePath)
}

export function createSkillLibrary({ dataDir } = {}) {
  if (!dataDir) throw new Error('createSkillLibrary: dataDir is required')
  const root = resolve(dataDir, GLOBAL_SKILLS_DIRNAME)
  const inboxRoot = join(root, GLOBAL_SKILL_INBOX_DIRNAME)

  /** Resolve `<root>/<name>` and prove it cannot leave the library (belt and braces over the name regex). */
  function skillDir(name) {
    const dir = resolve(root, assertName(name))
    if (!dir.startsWith(root + sep)) throw new Error(`技能路径越界：${name}`)
    return dir
  }

  function ensureRoot() {
    if (existsSync(root)) {
      if (!isRealDir(root)) throw new Error(`全局技能库根目录不是普通目录：${root}`)
      return
    }
    mkdirSync(root, { recursive: true, mode: 0o700 })
  }

  function readMeta(dir) {
    const metaPath = join(dir, 'meta.json')
    if (!isRealFile(metaPath)) return null
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
      return meta && typeof meta === 'object' ? meta : null
    } catch {
      return null
    }
  }

  /** One library entry with its effective status, or null when the directory is not a usable skill. */
  function loadEntry(name, includeClipping = false) {
    if (!isValidGlobalSkillName(name)) return null
    const dir = join(root, name)
    if (!isRealDir(dir)) return null
    const file = join(dir, 'SKILL.md')
    if (!isRealFile(file)) return null
    let body = ''
    try {
      body = readFileSync(file, 'utf8')
    } catch {
      return null
    }
    const meta = readMeta(dir) || {}
    const { fields } = parseGlobalSkillFrontmatter(body)
    const hash = sha256(body)
    const stored = GLOBAL_SKILL_STATUSES.includes(meta.status) ? meta.status : 'pending'
    const modifiedSinceApproval = stored === 'approved' && meta.approvedSha256 !== hash
    const description = oneLine(fields.description || meta.description || '')
    return {
      name,
      description: description.slice(0, GLOBAL_SKILL_DESCRIPTION_MAX_CHARS),
      ...(includeClipping ? { descriptionClipped: description.length > GLOBAL_SKILL_DESCRIPTION_MAX_CHARS } : {}),
      status: modifiedSinceApproval ? 'pending' : stored,
      modifiedSinceApproval,
      projectId: String(meta.projectId || ''),
      sourceTodoId: String(meta.sourceTodoId || ''),
      authorAgentId: String(meta.authorAgentId || ''),
      createdAt: Number(meta.createdAt || 0) || 0,
      updatedAt: Number(meta.updatedAt || 0) || 0,
      reviewedAt: Number(meta.reviewedAt || 0) || 0,
      sha256: hash,
      path: file,
    }
  }

  function listGlobalSkills({ status = '', includeClipping = false } = {}) {
    if (status && !GLOBAL_SKILL_STATUSES.includes(status)) throw new Error(`未知技能状态：${status}`)
    if (!isRealDir(root)) return []
    let entries = []
    try {
      entries = readdirSync(root, { withFileTypes: true })
    } catch {
      return []
    }
    const names = entries
      .filter(e => e.isDirectory() && !e.isSymbolicLink() && isValidGlobalSkillName(e.name))
      .map(e => e.name)
      .sort()
      .slice(0, GLOBAL_SKILL_LIST_MAX)
    const out = []
    for (const n of names) {
      const entry = loadEntry(n, includeClipping)
      if (entry && (!status || entry.status === status)) out.push(entry)
    }
    return out
  }

  function getGlobalSkill(name) {
    return loadEntry(assertName(name))
  }

  /**
   * Write (or rewrite) a skill as `pending`. An `approved` skill is never overwritten by a write:
   * the author must pick a new name, so a worker cannot knock a reviewed skill out of every prompt.
   */
  function writeGlobalSkill({
    name, description = '', content = '', projectId = '', sourceTodoId = '', authorAgentId = '',
  } = {}) {
    const dir = skillDir(name)
    let body = String(content ?? '')
    const desc = oneLine(description)
    const { fields, hasFrontmatter } = parseGlobalSkillFrontmatter(body)
    if (!hasFrontmatter) {
      if (!desc) throw new Error('技能缺少 description：请在 frontmatter 或参数里提供')
      body = `---\nname: ${name}\ndescription: ${desc}\n---\n\n${body.trim()}\n`
    } else if (!oneLine(fields.description) && !desc) {
      throw new Error('技能 frontmatter 缺少 description')
    }
    if (!body.trim()) throw new Error('技能内容为空')
    if (Buffer.byteLength(body, 'utf8') > GLOBAL_SKILL_MAX_BYTES) {
      throw new Error(`技能内容超过 ${GLOBAL_SKILL_MAX_BYTES} 字节上限`)
    }
    const existing = isRealDir(dir) ? loadEntry(name) : null
    if (existing && existing.status === 'approved') {
      throw new Error(`全局技能「${name}」已审核通过，不允许覆盖；请换一个名称提交新版本`)
    }
    ensureRoot()
    if (existsSync(dir) && !isRealDir(dir)) throw new Error(`技能目录不是普通目录：${name}`)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const prev = readMeta(dir) || {}
    const t = Date.now()
    writeAtomic(join(dir, 'SKILL.md'), body)
    const meta = {
      status: 'pending',
      projectId: String(projectId || ''),
      sourceTodoId: String(sourceTodoId || ''),
      authorAgentId: String(authorAgentId || ''),
      createdAt: Number(prev.createdAt) || t,
      updatedAt: t,
      description: oneLine(fields.description || desc).slice(0, GLOBAL_SKILL_DESCRIPTION_MAX_CHARS),
      sha256: sha256(body),
    }
    writeAtomic(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`)
    return loadEntry(name)
  }

  /** Move a skill to approved / rejected / pending. Approval binds the current SKILL.md hash. */
  function reviewGlobalSkill({ name, status, reviewer = '' } = {}) {
    if (!GLOBAL_SKILL_STATUSES.includes(status)) throw new Error(`未知技能状态：${status}`)
    const dir = skillDir(name)
    const entry = isRealDir(dir) ? loadEntry(name) : null
    if (!entry) throw new Error(`全局技能不存在：${name}`)
    const meta = readMeta(dir) || {}
    const t = Date.now()
    const next = {
      ...meta,
      status,
      reviewedAt: t,
      reviewer: String(reviewer || ''),
      sha256: entry.sha256,
      approvedSha256: status === 'approved' ? entry.sha256 : '',
    }
    writeAtomic(join(dir, 'meta.json'), `${JSON.stringify(next, null, 2)}\n`)
    return loadEntry(name)
  }

  /**
   * Prompt index of approved skills only: name + description + absolute path, hard-capped at `budgetChars`.
   * `excludeNames` drops skills shadowed by a repository skill of the same name (repo skills win).
   */
  function readIndex({ budgetChars = GLOBAL_SKILL_INDEX_MAX_CHARS, excludeNames = [] } = {}) {
    const skip = new Set((excludeNames || []).map(n => String(n)))
    const list = listGlobalSkills({ status: 'approved' }).filter(s => !skip.has(s.name))
    return formatGlobalSkillIndex(list, budgetChars)
  }

  /** Inbox drop directory for one card (the worker writes `<this>/<name>/SKILL.md`). */
  function inboxDirFor(todoId) {
    const id = String(todoId || '')
    if (!TODO_ID_RE.test(id)) throw new Error(`非法 todoId：${id.slice(0, 80)}`)
    return join(inboxRoot, id)
  }

  /**
   * Turn every `.inbox/<todoId>/<name>/SKILL.md` into a pending library entry. `resolveTodo(todoId)` must
   * return `{ projectId, agentId }` for a real card, or null (unknown cards are left in place and reported).
   * Consumed drops are deleted; rejected ones stay so the author can fix them.
   */
  function ingestInbox({ resolveTodo = () => null } = {}) {
    const result = { ingested: [], rejected: [] }
    if (!isRealDir(root) || !isRealDir(inboxRoot)) return result
    let todoDirs = []
    try {
      todoDirs = readdirSync(inboxRoot, { withFileTypes: true })
    } catch {
      return result
    }
    for (const td of todoDirs) {
      if (!td.isDirectory() || td.isSymbolicLink() || !TODO_ID_RE.test(td.name)) continue
      const todoPath = join(inboxRoot, td.name)
      const owner = resolveTodo(td.name)
      let drops = []
      try {
        drops = readdirSync(todoPath, { withFileTypes: true })
      } catch {
        continue
      }
      for (const d of drops) {
        const dropPath = join(todoPath, d.name)
        const reject = reason => result.rejected.push({ todoId: td.name, name: d.name, reason })
        if (!d.isDirectory() || d.isSymbolicLink()) { reject('不是普通目录'); continue }
        if (!isValidGlobalSkillName(d.name)) { reject('非法技能名称'); continue }
        if (!owner) { reject('来源卡片不存在'); continue }
        const file = join(dropPath, 'SKILL.md')
        if (!isRealFile(file)) { reject('缺少 SKILL.md（或为软链）'); continue }
        let body = ''
        try {
          const size = lstatSync(file).size
          if (size > GLOBAL_SKILL_MAX_BYTES) { reject(`超过 ${GLOBAL_SKILL_MAX_BYTES} 字节`); continue }
          body = readHead(file, GLOBAL_SKILL_MAX_BYTES)
        } catch (err) {
          reject(String(err?.message || err))
          continue
        }
        try {
          const entry = writeGlobalSkill({
            name: d.name,
            content: body,
            projectId: owner.projectId || '',
            sourceTodoId: td.name,
            authorAgentId: owner.agentId || '',
          })
          rmSync(dropPath, { recursive: true, force: true })
          result.ingested.push({ todoId: td.name, name: d.name, status: entry?.status || 'pending' })
        } catch (err) {
          reject(String(err?.message || err))
        }
      }
      try {
        if (!readdirSync(todoPath).length) rmSync(todoPath, { recursive: true, force: true })
      } catch {}
    }
    return result
  }

  return {
    root,
    inboxRoot,
    listGlobalSkills,
    getGlobalSkill,
    writeGlobalSkill,
    reviewGlobalSkill,
    readIndex,
    inboxDirFor,
    ingestInbox,
  }
}

/** Budgeted prompt block for approved global skills. Returns '' when there is nothing to show. */
export function formatGlobalSkillIndex(skills = [], maxChars = GLOBAL_SKILL_INDEX_MAX_CHARS, onEntry) {
  const list = (Array.isArray(skills) ? skills : []).filter(s => s && s.name && s.path)
  if (!list.length) return ''
  const intro = '使用前请先用文件工具读取对应 SKILL.md 全文（绝对路径如下）。'
  const clips = onEntry ? [] : null
  const lines = list.map(s => {
    const desc = oneLine(s.description)
    const tooLong = desc.length > GLOBAL_SKILL_DESCRIPTION_MAX_CHARS
    clips?.push(s.descriptionClipped || tooLong)
    const clipped = tooLong ? `${desc.slice(0, GLOBAL_SKILL_DESCRIPTION_MAX_CHARS)}…` : desc
    return `- ${s.name}: ${clipped || '(no description)'} (${s.path})`
  })
  const note = n => `…（另有 ${n} 个全局技能因索引上限 ${maxChars} 字未列出）`
  let out = intro
  let shown = 0
  for (let i = 0; i < lines.length; i += 1) {
    const rest = lines.length - i - 1
    const next = `${out}\n${lines[i]}`
    if (next.length + (rest ? note(rest).length + 1 : 0) > maxChars) break
    out = next
    shown += 1
    onEntry?.(list[i].name, `\n${lines[i]}`, clips[i] ? ['description_limit'] : [])
  }
  if (shown < lines.length) out = `${out}\n${note(lines.length - shown)}`
  return out.length > maxChars ? out.slice(0, maxChars) : out
}
