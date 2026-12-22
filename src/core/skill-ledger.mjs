// Team-level and worktree-level skill ledger for infinite-code (zero external dependencies).
// Reads `.agents/skills/<dir>/SKILL.md` frontmatter only (first 4 KB, never full bodies).
// Team skills are read strictly from git refs (`git ls-tree` / `git cat-file` / `git log`),
// never from a working tree. Nothing here mutates any repository.
import { execFile } from 'node:child_process'
import { existsSync, openSync, readSync, closeSync, readdirSync, lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { buildAugmentedEnv, readBranchTip } from './git-engine.mjs'
export { readBranchTip }

export const SKILLS_ROOT = '.agents/skills'
export const TEAM_SKILL_LIST_MAX = 200
export const SKILL_TIMELINE_NAMES_MAX = 20
export const SKILL_INDEX_MAX_CHARS = 1600
export const SKILL_DESCRIPTION_MAX_CHARS = 200
export const SKILL_INDEX_HEADING = 'Worktree Skills (.agents/skills/*/SKILL.md, index only):'
export const SKILL_WRITE_RULE = '- 如果本卡沉淀出值得复用的工作能力，请将其写为技能文件 `.agents/skills/<name>/SKILL.md`（头部 frontmatter 包含 `---`、`name:`、`description:`、`---`，随后为正文）；使用任何已有技能前请先用文件工具读取对应 SKILL.md。工作树内写入的技能对本卡立即生效；代码卡提交变更时请一并提交技能文件参与审查，纯文本卡不要仅为此产生 git 提交。'

const SKILL_HEAD_BYTES = 4096
const SKILL_DESCRIPTION_MAX = 300
const GIT_TIMEOUT_MS = 10000

// #66 self-written tools: `.agents/tools/<name>` scripts, indexed (name + first comment line) into worker prompts.
export const AGENT_TOOLS_ROOT = '.agents/tools'
export const TOOL_INDEX_MAX_CHARS = 800
export const TOOL_LIST_MAX = 50
export const TOOL_DESCRIPTION_MAX_CHARS = 160
export const TOOL_INDEX_HEADING = 'Worktree Tools (.agents/tools/*，可直接执行，index only):'
const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const TOOL_HEAD_BYTES = 1024

import { createSkillLibrary } from './skill-library.mjs'
export { createSkillLibrary, formatGlobalSkillIndex, GLOBAL_SKILL_INDEX_HEADING, GLOBAL_SKILL_INDEX_MAX_CHARS } from './skill-library.mjs'

const unsafeSkillDir = n => !n || n.includes('..') || /[\\/]/.test(n) || n.startsWith('.') || /[\u0000-\u001f]/.test(n)

function git(repoPath, args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: repoPath, env: buildAugmentedEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(String(stdout))
    })
  })
}

function readFileHeadUtf8(filePath, maxBytes = SKILL_HEAD_BYTES) {
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(maxBytes)
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/**
 * #66 workspace-mode guard: true only when `repoPath` is inside a git work tree. Never throws;
 * a missing directory, a plain folder or a git failure all return false so callers degrade to "no git".
 */
export async function isGitRepoPath(repoPath) {
  if (!repoPath) return false
  try {
    if (!lstatSync(repoPath).isDirectory()) return false
  } catch {
    return false
  }
  try {
    return (await git(repoPath, ['rev-parse', '--is-inside-work-tree'])).trim() === 'true'
  } catch {
    return false
  }
}

/** Skill directory names under `.agents/skills/` named by a list of repository paths (sorted, unique, safe). */
export function skillDirsOfPaths(paths = []) {
  const dirs = new Set()
  for (const raw of paths) {
    const p = String(raw || '').trim()
    if (!p.startsWith(`${SKILLS_ROOT}/`)) continue
    const tail = p.slice(SKILLS_ROOT.length + 1)
    const dir = tail.split('/')[0]
    // A file straight in .agents/skills/ (no subdirectory) is not a skill.
    if (!dir || dir === tail || unsafeSkillDir(dir)) continue
    dirs.add(dir)
  }
  return [...dirs].sort()
}

/**
 * The skill directories added or modified between `fromSha` and `toSha` (deletions excluded).
 * Returns [] when either sha is missing, equal, or git fails.
 */
export async function skillsChangedBetween(repoPath, fromSha, toSha) {
  if (!repoPath || !fromSha || !toSha || fromSha === toSha) return []
  if (!(await isGitRepoPath(repoPath))) return [] // #66: workspace project, no git diff to read
  try {
    const out = await git(repoPath, ['diff', '--name-only', '--no-renames', '--diff-filter=AM', fromSha, toSha, '--', `${SKILLS_ROOT}/`])
    return skillDirsOfPaths(out.split('\n'))
  } catch {
    return []
  }
}

/** The timeline line of a merge that brought skills in; '' when it brought none. */
export function skillsMergedTimelineText(baseBranch, dirs = []) {
  if (!Array.isArray(dirs) || !dirs.length) return ''
  const shown = dirs.slice(0, SKILL_TIMELINE_NAMES_MAX)
  const more = dirs.length > shown.length ? ` 等（另 ${dirs.length - shown.length} 个未列出）` : ''
  return `本卡带入 ${dirs.length} 个技能进 ${baseBranch || 'main'}：${shown.join('、')}${more}`
}

/** Parse YAML-like frontmatter (`name` and `description`) from the first 4 KB of SKILL.md. */
export function parseSkillFrontmatter(head) {
  const m = String(head || '').replace(/^\uFEFF/, '').slice(0, SKILL_HEAD_BYTES).match(/^---\r?\n([\s\S]*?)\r?\n---/)
  const fields = {}
  for (const line of (m ? m[1] : '').split(/\r?\n/)) {
    const kv = line.match(/^(name|description)\s*:\s*(.*)$/)
    if (kv) fields[kv[1]] = kv[2].trim().replace(/^(['"])(.*)\1$/, '$2')
  }
  return fields
}

/**
 * Traceable origin of a team skill on `branch`: first commit adding `<dir>/SKILL.md`
 * and optional `#N` card number from commit subject.
 */
async function skillOrigin(repoPath, branch, dir) {
  const path = `${SKILLS_ROOT}/${dir}/SKILL.md`
  const earliest = async extra => {
    try {
      const out = await git(repoPath, ['log', ...extra, branch, '--diff-filter=A', '--format=%H%x09%s', '--', path])
      const lines = out.split('\n').filter(Boolean)
      const [sha = '', ...rest] = (lines[lines.length - 1] || '').split('\t')
      const num = rest.join('\t').match(/#(\d+)/)
      return { sha, card: num ? Number(num[1]) : null }
    } catch {
      return { sha: '', card: null }
    }
  }
  const line = await earliest(['--first-parent'])
  const card = line.card ?? (await earliest([])).card
  return { commit: line.sha ? line.sha.slice(0, 12) : '', card: card ?? null }
}

const TEAM_SKILLS_CACHE_MAX = 128
const teamSkillsCache = new Map() // `${resolve(repoPath)}::${branch}::${tip}` -> skills[]

export function clearTeamSkillsCache() {
  teamSkillsCache.clear()
}

/**
 * Team-level skills of a project: every `.agents/skills/<dir>/SKILL.md` on `refs/heads/<branch>`,
 * sorted by directory name, capped at TEAM_SKILL_LIST_MAX. Pure read-only git, cached by (repoPath, branch, tipSha).
 */
export async function listTeamSkills(repoPath, branch = 'main', { useCache = true } = {}) {
  if (!repoPath || !branch) return { skills: [], error: 'no repository or branch', tipSha: '', cached: false }
  // #66: a workspace (non-git) project has no team skills on any branch; report it as such, not as an error.
  if (!(await isGitRepoPath(repoPath))) return { skills: [], error: '', tipSha: '', cached: false, workspace: true }
  const tip = await readBranchTip(repoPath, branch)
  if (!tip) return { skills: [], error: `branch ${branch} not found`, tipSha: '', cached: false }

  const cacheKey = `${resolve(repoPath)}::${branch}::${tip}`
  if (useCache && teamSkillsCache.has(cacheKey)) {
    const cachedSkills = teamSkillsCache.get(cacheKey)
    return {
      skills: cachedSkills.map(s => ({ ...s })),
      error: '',
      tipSha: tip,
      cached: true,
    }
  }

  let listing = ''
  try {
    listing = await git(repoPath, ['ls-tree', '--name-only', `${tip}:${SKILLS_ROOT}`])
  } catch {
    if (useCache) {
      if (teamSkillsCache.size >= TEAM_SKILLS_CACHE_MAX) {
        const oldest = teamSkillsCache.keys().next().value
        teamSkillsCache.delete(oldest)
      }
      teamSkillsCache.set(cacheKey, [])
    }
    return { skills: [], error: '', tipSha: tip, cached: false } // no .agents/skills on this branch
  }
  const dirs = listing
    .split('\n')
    .map(s => s.trim())
    .filter(d => d && !unsafeSkillDir(d))
    .sort()
    .slice(0, TEAM_SKILL_LIST_MAX)
  const skills = []
  for (const dir of dirs) {
    let head = ''
    try {
      const type = (await git(repoPath, ['cat-file', '-t', `${tip}:${SKILLS_ROOT}/${dir}/SKILL.md`])).trim()
      if (type !== 'blob') continue
      head = (await git(repoPath, ['cat-file', 'blob', `${tip}:${SKILLS_ROOT}/${dir}/SKILL.md`])).slice(0, SKILL_HEAD_BYTES)
    } catch {
      continue
    }
    const fields = parseSkillFrontmatter(head)
    const origin = await skillOrigin(repoPath, tip, dir)
    skills.push({
      dir,
      name: fields.name && !unsafeSkillDir(fields.name) ? fields.name : dir,
      description: String(fields.description || '').slice(0, SKILL_DESCRIPTION_MAX),
      sourceCard: origin.card,
      sourceCommit: origin.commit,
    })
  }
  if (useCache) {
    if (teamSkillsCache.size >= TEAM_SKILLS_CACHE_MAX) {
      const oldest = teamSkillsCache.keys().next().value
      teamSkillsCache.delete(oldest)
    }
    teamSkillsCache.set(cacheKey, skills.map(s => ({ ...s })))
  }
  return { skills, error: '', tipSha: tip, cached: false }
}

/**
 * Worktree-level skills found on disk at `<worktreePath>/.agents/skills/<dir>/SKILL.md`.
 * Only frontmatter (first 4 KB) is read, sorted by dir. Symlinks are explicitly rejected via lstatSync.
 */
export function listWorktreeSkills(worktreePath, { includeClipping = false } = {}) {
  if (!worktreePath) return { skills: [], error: '' }
  const root = join(worktreePath, SKILLS_ROOT)
  if (!existsSync(root)) return { skills: [], error: '' }
  try {
    const rootStat = lstatSync(root)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { skills: [], error: '' }
  } catch (err) {
    return { skills: [], error: String(err?.message || err) }
  }
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch (err) {
    return { skills: [], error: String(err?.message || err) }
  }
  const dirs = entries
    .filter(e => !e.isSymbolicLink() && e.isDirectory() && !unsafeSkillDir(e.name))
    .map(e => e.name)
    .sort()
    .slice(0, TEAM_SKILL_LIST_MAX)
  const skills = []
  for (const dir of dirs) {
    const dirPath = join(root, dir)
    const filePath = join(dirPath, 'SKILL.md')
    try {
      const dirStat = lstatSync(dirPath)
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue
      const fileStat = lstatSync(filePath)
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) continue
      const head = readFileHeadUtf8(filePath, SKILL_HEAD_BYTES)
      const fields = parseSkillFrontmatter(head)
      const description = String(fields.description || '')
      skills.push({
        dir,
        name: fields.name && !unsafeSkillDir(fields.name) ? fields.name : dir,
        description: description.slice(0, SKILL_DESCRIPTION_MAX),
        ...(includeClipping ? { descriptionClipped: description.length > SKILL_DESCRIPTION_MAX } : {}),
      })
    } catch {
      continue
    }
  }
  return { skills, error: '' }
}

// Repository skills shadow global names even if the repository index itself runs out of space.
export function unshadowedGlobalSkills(skills, globalSkills) {
  const repoNames = new Set((Array.isArray(skills) ? skills : []).map(s => s?.name).filter(Boolean))
  return (Array.isArray(globalSkills) ? globalSkills : []).filter(s => s && !repoNames.has(s.name))
}

/** Format a budgeted skill index block for worker prompts (name + description + path only). */
export function formatSkillIndex(skills = [], maxChars = SKILL_INDEX_MAX_CHARS, onEntry) {
  const list = (Array.isArray(skills) ? skills : []).filter(s => s && s.dir && s.name)
  if (!list.length) return ''
  const oneLine = v => String(v || '').replace(/\s+/g, ' ').trim()
  const intro = '使用任意技能前请先用文件工具读取对应 SKILL.md 正文。'
  const clips = onEntry ? [] : null
  const lines = list.map(s => {
    const desc = oneLine(s.description)
    const tooLong = desc.length > SKILL_DESCRIPTION_MAX_CHARS
    clips?.push(s.descriptionClipped || tooLong)
    const clipped = tooLong ? `${desc.slice(0, SKILL_DESCRIPTION_MAX_CHARS)}…` : desc
    return `- ${oneLine(s.name)}: ${clipped || '(no description)'} (.agents/skills/${s.dir}/SKILL.md)`
  })
  const note = n => `…（另有 ${n} 个技能因索引上限 ${maxChars} 字未列出，请检查 .agents/skills）`
  let out = intro
  let shown = 0
  for (let i = 0; i < lines.length; i += 1) {
    const rest = lines.length - i - 1
    const next = `${out}\n${lines[i]}`
    if (next.length + (rest ? note(rest).length + 1 : 0) > maxChars) break
    out = next
    shown += 1
    onEntry?.(list[i].dir, `\n${lines[i]}`, clips[i] ? ['description_limit'] : [])
  }
  if (shown < lines.length) out = `${out}\n${note(lines.length - shown)}`
  return out.length > maxChars ? out.slice(0, maxChars) : out
}

/** Description of a tool script: the first comment line after an optional shebang ('' when none). */
export function parseToolDescription(head) {
  const lines = String(head || '').replace(/^\uFEFF/, '').split(/\r?\n/).slice(0, 12)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (i === 0 && line.startsWith('#!')) continue
    if (!line) continue
    const m = line.match(/^(?:#+|\/\/+|--|;+|rem\s)\s*(.*)$/i)
    if (!m) return ''
    const text = m[1].replace(/\s+/g, ' ').trim()
    if (/^-\*-.*-\*-$/.test(text) || /^(eslint|shellcheck|@ts-)/i.test(text)) continue
    if (text) return text
  }
  return ''
}

/**
 * #66: self-written tools at `<dir>/.agents/tools/<name>` (regular files only, symlinks rejected via lstat,
 * no recursion, nothing outside that one directory is scanned). A file counts as a tool when it carries a
 * shebang or an executable bit. Sorted by name, capped at TOOL_LIST_MAX.
 */
export function listAgentTools(dir) {
  if (!dir) return { tools: [], error: '' }
  const root = join(dir, AGENT_TOOLS_ROOT)
  try {
    const st = lstatSync(root)
    if (st.isSymbolicLink() || !st.isDirectory()) return { tools: [], error: '' }
  } catch {
    return { tools: [], error: '' }
  }
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch (err) {
    return { tools: [], error: String(err?.message || err) }
  }
  const tools = []
  for (const name of entries.filter(e => e.isFile() && !e.isSymbolicLink() && TOOL_NAME_RE.test(e.name)).map(e => e.name).sort()) {
    if (tools.length >= TOOL_LIST_MAX) break
    const filePath = join(root, name)
    try {
      const st = lstatSync(filePath)
      if (st.isSymbolicLink() || !st.isFile()) continue
      const head = readFileHeadUtf8(filePath, TOOL_HEAD_BYTES)
      const executable = (st.mode & 0o111) !== 0
      if (!executable && !head.startsWith('#!')) continue
      tools.push({
        name,
        description: parseToolDescription(head).slice(0, TOOL_DESCRIPTION_MAX_CHARS),
        executable,
        path: `${AGENT_TOOLS_ROOT}/${name}`,
      })
    } catch {
      continue
    }
  }
  return { tools, error: '' }
}

/** Budgeted tool index for worker prompts (name + description + how to run), hard-capped at `maxChars`. */
export function formatToolIndex(tools = [], maxChars = TOOL_INDEX_MAX_CHARS) {
  const list = (Array.isArray(tools) ? tools : []).filter(t => t && t.name && t.path)
  if (!list.length) return ''
  const oneLine = v => String(v || '').replace(/\s+/g, ' ').trim()
  const intro = '在工作目录下直接执行（先读脚本确认参数）：'
  const lines = list.map(t => {
    const run = t.executable ? `./${t.path}` : `chmod +x ./${t.path} 后执行（未设可执行位）`
    return `- ${t.name}: ${oneLine(t.description) || '(no description)'} → ${run}`
  })
  const note = n => `…（另有 ${n} 个脚本因索引上限 ${maxChars} 字未列出，请检查 ${AGENT_TOOLS_ROOT}）`
  let out = intro
  let shown = 0
  for (let i = 0; i < lines.length; i += 1) {
    const rest = lines.length - i - 1
    const next = `${out}\n${lines[i]}`
    if (next.length + (rest ? note(rest).length + 1 : 0) > maxChars) break
    out = next
    shown += 1
  }
  if (shown < lines.length) out = `${out}\n${note(lines.length - shown)}`
  return out.length > maxChars ? out.slice(0, maxChars) : out
}

/**
 * #66: everything a worker prompt needs beyond the repository skill index — approved global skills, the
 * `.agents/tools` index and the self-serve mode with its write locations. Never throws: a broken library
 * degrades to "no global skills" with a warning, a non-git project degrades to workspace mode.
 *  - worktree:      card has an isolated worktree (skills/tools go there, reviewed with the commit);
 *  - repo-readonly: git project, no worktree (text/ops card) — skills to the global inbox, no tool location;
 *  - workspace:     project directory is not a git repo — skills to the global inbox, tools into the project dir.
 */
export async function collectSelfServeContext({ dataDir, db = null, log = null, todo, project = null, worktreePath = '' } = {}) {
  const repoPath = project?.repoPath || ''
  const mode = worktreePath ? 'worktree' : ((await isGitRepoPath(repoPath)) ? 'repo-readonly' : 'workspace')
  let globalSkills = []
  let inboxDir = ''
  try {
    const lib = createSkillLibrary({ dataDir })
    lib.ingestInbox({ resolveTodo: id => db?.getTodo?.(id) || null })
    globalSkills = lib.listGlobalSkills({ status: 'approved' })
    if (mode !== 'worktree' && todo?.id) inboxDir = lib.inboxDirFor(todo.id)
  } catch (err) {
    log?.warn?.('[core] global skill library unavailable', { todoId: todo?.id || '', error: String(err?.message || err) })
  }
  const { tools } = listAgentTools(worktreePath || repoPath)
  const toolsDir = mode === 'workspace' && repoPath ? join(repoPath, AGENT_TOOLS_ROOT) : ''
  return { globalSkills, tools, selfServe: { mode, inboxDir, toolsDir } }
}
