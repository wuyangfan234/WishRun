// Pure Git CLI engine for infinite-code (execFile('git', ...), zero third-party dependencies).
// Covers worktree isolation, dependency symlink bootstrap/cleanup, budgeted diff snapshots,
// review SHA binding, branch merging, and read-only repository browsing.
import { execFile, execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { findExecutable, pathDirs } from '../harness/cli-process.mjs'
import { CHANGELOG_MARKER_SIZE, isChangelogPath, mergeChangelogEntries } from './changelog-merge.mjs'
import { applyDiffBudget, clampDiffs } from './diff-budget.mjs'
import { DEFAULT_TEST_FILE_RE, KNOWN_SKIPS_FILE, RUN_MANIFEST_FILES, parseKnownSkips } from './run-manifest.mjs'
import { RUN_TIMEOUT_MS } from '../shared/limits.mjs'

const GIT_SLOW_TIMEOUT_MS = 240_000
const GIT_CLONE_TIMEOUT_MS = 300_000
const EPHEMERAL_CACHE_SEGMENTS = new Set(['__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.vitest', '.DS_Store', '.coverage'])

export const WORKTREE_BOOTSTRAP_LIMITS = Object.freeze({
  maxDepth: 3,
  maxSymlinks: 16,
  depDirNames: Object.freeze(['node_modules', '.venv', 'venv']),
})

const IGNORE_WALK_DIRS = new Set(['.git', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.cache', '__pycache__', 'target'])
const COMMIT_SHA_RE = /^[0-9a-fA-F]{4,64}$/
const FULL_OID_RE = /^[0-9a-fA-F]{40,64}$/
const MAX_DRIFT_CONFLICT_FILES = 20
const MAX_FIRST_PARENT_SCAN = 2000
const DRIFT_CACHE_TTL_MS = 3000
const DRIFT_CACHE_MAX = 200

export function extraBinDirs(home = homedir()) {
  const dirs = process.platform === 'win32' ? [join(home, '.local', 'bin')] : [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    join(home, '.local', 'bin'),
  ]
  return dirs.filter(d => existsSync(d))
}

export function buildAugmentedEnv(baseEnv = process.env) {
  const parts = pathDirs(baseEnv)
  const seen = new Set(parts)
  for (const dir of extraBinDirs()) {
    if (!seen.has(dir)) {
      parts.push(dir)
      seen.add(dir)
    }
  }
  const result = { ...baseEnv, PATH: parts.join(delimiter), GIT_TERMINAL_PROMPT: '0' }
  if (process.platform === 'win32') {
    delete result.Path
    delete result.path
  }
  return result
}

export function resolveBinary(name, env = buildAugmentedEnv()) {
  return findExecutable(name, env, process.platform, { requireMode: false }) || ''
}

function resolveOptionalPath(p) {
  const s = String(p || '').trim()
  return s ? resolve(s) : ''
}

export function gitExec(args, { cwd, env = buildAugmentedEnv(), timeoutMs = 60_000, maxBuffer = 16 * 1024 * 1024, input } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile('git', ['-c', 'core.quotepath=false', ...args], { cwd, env, timeout: timeoutMs, maxBuffer, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || err.message || 'git command failed').trim()
        const wrapped = new Error(`git ${args[0] || ''} failed: ${msg}`)
        wrapped.stdout = String(stdout || '')
        wrapped.stderr = String(stderr || '')
        wrapped.exitStatus = typeof err.code === 'number' ? err.code : 1
        wrapped.exitCode = err.code // not a number when Git was killed or never started
        rejectPromise(wrapped)
        return
      }
      resolvePromise({ stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
    if (input !== undefined) {
      child.stdin?.on('error', () => {}) // a git that exits early reports its own error above
      child.stdin?.end(input)
    }
  })
}

// `opts.faults` collects the commands that gave no answer: killed, never started, or a fatal error. Exit 1 is an answer
// ("no merge base", "not an ancestor").
async function gitTry(args, opts) {
  try {
    const res = await gitExec(args, opts)
    return { ok: true, ...res }
  } catch (err) {
    if (err.exitCode !== 1) opts?.faults?.push(args[0])
    return { ok: false, stdout: err.stdout || '', stderr: err.stderr || err.message, error: err }
  }
}

export function parseGithubRepoInput(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  const https = text.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i)
  if (https) return { owner: https[1], repo: https[2], slug: `${https[1]}/${https[2]}`, cloneUrl: `https://github.com/${https[1]}/${https[2]}.git` }
  const ssh = text.match(/^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i)
  if (ssh) return { owner: ssh[1], repo: ssh[2], slug: `${ssh[1]}/${ssh[2]}`, cloneUrl: `https://github.com/${ssh[1]}/${ssh[2]}.git` }
  const slug = text.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/)
  if (slug) return { owner: slug[1], repo: slug[2], slug: `${slug[1]}/${slug[2]}`, cloneUrl: `https://github.com/${slug[1]}/${slug[2]}.git` }
  return null
}

export async function detectGithubRemote(repoPath) {
  const res = await gitTry(['remote', 'get-url', 'origin'], { cwd: repoPath })
  if (!res.ok) return { remoteUrl: '', githubRepo: '' }
  const remoteUrl = res.stdout.trim()
  const parsed = parseGithubRepoInput(remoteUrl)
  return { remoteUrl, githubRepo: parsed?.slug || '' }
}

export async function inspectRepo(repoPath) {
  const target = resolveOptionalPath(repoPath)
  if (!target || !existsSync(target)) {
    return { exists: false, isGitRepo: false, repoPath: target, error: '目录不存在' }
  }
  const top = await gitTry(['rev-parse', '--show-toplevel'], { cwd: target })
  if (!top.ok) {
    return { exists: true, isGitRepo: false, repoPath: target, error: '不是有效的 Git 仓库' }
  }
  const root = resolve(top.stdout.trim())
  const branchRes = await gitTry(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root })
  const headRes = await gitTry(['rev-parse', 'HEAD'], { cwd: root })
  const statusRes = await gitTry(['status', '--porcelain'], { cwd: root })
  const remote = await detectGithubRemote(root)
  const defaultBranchRes = await gitTry(['symbolic-ref', 'refs/remotes/origin/HEAD'], { cwd: root })
  const defaultBranch = defaultBranchRes.ok
    ? defaultBranchRes.stdout.trim().replace(/^refs\/remotes\/origin\//, '')
    : (branchRes.ok && branchRes.stdout.trim() !== 'HEAD' ? branchRes.stdout.trim() : 'main')

  return {
    exists: true,
    isGitRepo: true,
    repoPath: root,
    currentBranch: branchRes.ok ? branchRes.stdout.trim() : '',
    defaultBranch: defaultBranch || 'main',
    headSha: headRes.ok ? headRes.stdout.trim() : '',
    clean: statusRes.ok ? statusRes.stdout.trim().length === 0 : false,
    dirtyCount: statusRes.ok ? statusRes.stdout.trim().split('\n').filter(Boolean).length : 0,
    remoteUrl: remote.remoteUrl,
    githubRepo: remote.githubRepo,
  }
}

export async function cloneGithubRepo({ githubRepo, targetDir, branch = '' }) {
  const parsed = parseGithubRepoInput(githubRepo)
  if (!parsed) throw new Error(`无效的 GitHub 仓库标识: ${githubRepo}`)
  const dest = resolveOptionalPath(targetDir)
  if (!dest) throw new Error('目标目录不能为空')
  if (existsSync(dest)) throw new Error(`目标目录已存在: ${dest}`)
  mkdirSync(dirname(dest), { recursive: true })
  const args = ['clone', '--depth', '50']
  if (branch) args.push('--branch', String(branch))
  args.push(parsed.cloneUrl, dest)
  await gitExec(args, { cwd: dirname(dest), timeoutMs: Math.max(RUN_TIMEOUT_MS, GIT_CLONE_TIMEOUT_MS) })
  return inspectRepo(dest)
}

export function discoverNestedDependencyDirs(repoPath, limits = WORKTREE_BOOTSTRAP_LIMITS) {
  const root = resolveOptionalPath(repoPath)
  if (!root || !existsSync(root)) return []
  const maxDepth = Number(limits?.maxDepth ?? WORKTREE_BOOTSTRAP_LIMITS.maxDepth)
  const maxSymlinks = Number(limits?.maxSymlinks ?? WORKTREE_BOOTSTRAP_LIMITS.maxSymlinks)
  const depNames = new Set(limits?.depDirNames || WORKTREE_BOOTSTRAP_LIMITS.depDirNames)
  const found = []

  function walk(dir, depth) {
    if (found.length >= maxSymlinks || depth > maxDepth) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (found.length >= maxSymlinks) break
      if (!ent.isDirectory()) continue
      if (IGNORE_WALK_DIRS.has(ent.name)) continue
      const full = join(dir, ent.name)
      const rel = relative(root, full)
      if (depNames.has(ent.name)) {
        found.push(rel)
        continue
      }
      walk(full, depth + 1)
    }
  }
  walk(root, 0)
  return found
}

export function bootstrapWorktreeDependencies(repoPath, worktreePath) {
  const root = resolveOptionalPath(repoPath)
  const wt = resolveOptionalPath(worktreePath)
  if (!root || !wt || !existsSync(root) || !existsSync(wt)) return []
  const deps = discoverNestedDependencyDirs(root)
  const linked = []
  for (const rel of deps) {
    const src = join(root, rel)
    const dst = join(wt, rel)
    if (!existsSync(src)) continue
    try {
      lstatSync(dst)
      continue // already exists in worktree
    } catch {}
    try {
      mkdirSync(dirname(dst), { recursive: true })
      symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir')
      linked.push(rel)
    } catch {}
  }
  return linked
}

export function cleanupBootstrapSymlinks(repoPath, worktreePath) {
  const resolvedRepo = resolveOptionalPath(repoPath)
  const root = resolvedRepo ? realpathSync(resolvedRepo) : ''
  const wt = resolveOptionalPath(worktreePath)
  if (!wt || !existsSync(wt)) return []
  const removed = []
  const depNames = new Set(WORKTREE_BOOTSTRAP_LIMITS.depDirNames)

  function walk(dir, depth) {
    if (depth > WORKTREE_BOOTSTRAP_LIMITS.maxDepth) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (IGNORE_WALK_DIRS.has(ent.name)) continue
      const full = join(dir, ent.name)
      if (ent.isSymbolicLink() && depNames.has(ent.name)) {
        try {
          const rawTarget = resolve(dirname(full), readlinkSync(full))
          let resolvedTarget = rawTarget
          try { resolvedTarget = realpathSync(rawTarget) } catch {}
          const matchesRoot = !root || within(resolvedTarget, root) || within(rawTarget, root)
          if (matchesRoot) {
            unlinkSync(full)
            removed.push(relative(wt, full))
          }
        } catch {}
        continue
      }
      if (ent.isDirectory()) walk(full, depth + 1)
    }
  }
  walk(wt, 0)
  return removed
}

export class WorktreeSafetyError extends Error {}

/** @deprecated Git's index.lock carries no owner information. Never unlink it on behalf of a caller. */
export function removeStaleIndexLock() {
  return false
}

async function waitForIndex(cwd) {
  // Ask Git for the per-worktree index. A live hook can hold its lock indefinitely, regardless of mtime.
  const index = await gitTry(['rev-parse', '--path-format=absolute', '--git-path', 'index'], { cwd })
  const path = index.stdout.trim()
  if (!index.ok || !isAbsolute(path)) throw new WorktreeSafetyError('无法核对 Git 索引位置，请检查工作树')
  for (const ms of [0, 25, 50, 100, 200, 400]) {
    if (ms) await delay(ms)
    try {
      if (!lstatSync(`${path}.lock`, { throwIfNoEntry: false })) return
    } catch {
      throw new WorktreeSafetyError('无法读取 Git 索引锁 index.lock，请检查工作树权限')
    }
  }
  throw new WorktreeSafetyError('Git 索引锁 index.lock 仍被占用，请等待 Git 操作结束后重试')
}

export async function ensureWorktree({ repoPath, worktreePath, branchName, baseBranch = 'main' }) {
  const root = resolveOptionalPath(repoPath)
  const wt = resolveOptionalPath(worktreePath)
  const branch = String(branchName || '').trim()
  const base = String(baseBranch || 'main').trim() || 'main'
  if (!root || !wt || !branch) throw new Error('ensureWorktree: repoPath, worktreePath, branchName 均为必填')

  await waitForIndex(root)
  mkdirSync(dirname(wt), { recursive: true })

  // Resolve base SHA (prefer local baseBranch, fall back to HEAD)
  const baseTipSha = await resolveCommitSha(root, base) || await resolveCommitSha(root, 'HEAD')
  if (!baseTipSha) {
    const fallbackErr = await gitTry(['rev-parse', base], { cwd: root })
    throw new Error(`无法解析仓库基准分支 ${base}: ${fallbackErr.stderr}`)
  }

  if (existsSync(wt) && existsSync(join(wt, '.git'))) {
    await waitForIndex(wt)
    await assertCardWorktree(root, wt, branch)
    const bootstrapped = bootstrapWorktreeDependencies(root, wt)
    const wtHead = await resolveCommitSha(wt, 'HEAD')
    const baseSha = (wtHead && await resolveMergeBase(wt, baseTipSha, wtHead)) || baseTipSha
    return { worktreePath: wt, branchName: branch, baseBranch: base, baseSha, baseTipSha, bootstrapped, reused: true }
  }

  // Prune stale worktree records before adding
  await gitTry(['worktree', 'prune'], { cwd: root })

  const branchExists = (await gitTry(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: root })).ok
  let baseSha = baseTipSha
  if (branchExists) {
    await gitExec(['worktree', 'add', wt, branch], { cwd: root, timeoutMs: GIT_SLOW_TIMEOUT_MS })
    const wtHead = await resolveCommitSha(wt, 'HEAD')
    baseSha = (wtHead && await resolveMergeBase(wt, baseTipSha, wtHead)) || baseTipSha
  } else {
    await gitExec(['worktree', 'add', '-b', branch, wt, baseTipSha], { cwd: root, timeoutMs: GIT_SLOW_TIMEOUT_MS })
  }

  const bootstrapped = bootstrapWorktreeDependencies(root, wt)
  return { worktreePath: wt, branchName: branch, baseBranch: base, baseSha, baseTipSha, bootstrapped, reused: false }
}

// path.relative handles Windows drive letters, case and separators. A different drive yields an absolute path.
function within(target, root) {
  const rel = relative(root, target)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

// realpath of the nearest existing ancestor + the missing tail, so /var vs /private/var (macOS) and other
// symlinked prefixes compare equal even when the leaf directory is already gone.
function canonicalPath(p) {
  let cur = resolve(String(p || ''))
  const tail = []
  for (;;) {
    try {
      return tail.length ? join(realpathSync(cur), ...tail.reverse()) : realpathSync(cur)
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return resolve(String(p || ''))
      tail.push(basename(cur))
      cur = parent
    }
  }
}

/** True when `target` is `root` itself or lies inside it (both canonicalised). */
export function isPathWithinRoot(target, root) {
  return within(canonicalPath(target), canonicalPath(root))
}

async function registeredWorktree(root, wt) {
  const res = await gitTry(['worktree', 'list', '--porcelain', '-z'], { cwd: root })
  if (!res.ok) return null
  const target = canonicalPath(wt)
  for (const record of res.stdout.split('\0\0')) {
    const [path, ...fields] = record.split('\0')
    if (!path.startsWith('worktree ') || relative(canonicalPath(path.slice('worktree '.length)), target)) continue
    return {
      branch: fields.find(f => f.startsWith('branch '))?.slice('branch '.length),
      head: fields.find(f => f.startsWith('HEAD '))?.slice('HEAD '.length),
      locked: fields.some(f => f === 'locked' || f.startsWith('locked ')),
    }
  }
  return null
}

// A matching SHA alone cannot distinguish a different branch or a detached HEAD at the same commit.
async function assertCardWorktree(root, wt, branchName) {
  const [repo, tree, entry] = await Promise.all([
    gitTry(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root }),
    gitTry(['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], { cwd: wt }),
    registeredWorktree(root, wt),
  ])
  const [common, top] = tree.stdout.trimEnd().split(/\r?\n/)
  if (!tree.ok || !top || relative(canonicalPath(top), canonicalPath(wt))) {
    throw new WorktreeSafetyError('工作树根目录与卡片登记路径不一致，已保留现场')
  }
  if (!repo.ok || !common || !repo.stdout.trim() || relative(canonicalPath(common), canonicalPath(repo.stdout.trim()))) {
    throw new WorktreeSafetyError('工作树的 Git 公共目录与项目仓库不一致，已保留现场')
  }
  if (!entry) throw new WorktreeSafetyError('项目仓库未登记该工作树，已保留现场')
  if (!FULL_OID_RE.test(entry.head)) throw new WorktreeSafetyError('无法核对登记工作树的 HEAD，已保留现场')
  const ref = await gitTry(['symbolic-ref', '--quiet', 'HEAD'], { cwd: wt })
  const actual = ref.ok ? ref.stdout.trim() : ''
  // Standalone Git callers without a card can bind to the initial registration for this operation.
  const expected = branchName === undefined ? entry.branch : `refs/heads/${branchName}`
  if (!actual || !actual.startsWith('refs/heads/') || actual !== expected || entry.branch !== expected) {
    const current = actual || (ref.error?.exitCode === 1 ? 'detached HEAD' : '不可读')
    throw new WorktreeSafetyError(`工作树 HEAD（${current}）与登记分支（${expected || '无'}）不一致，已保留现场`)
  }
  return entry
}

/**
 * Explicit discard and disposable candidate worktrees may contain changes. Keep the ownership boundary
 * and let Git have the final say even with --force. Post-merge cleanup uses removeWorktreeAfterMerge.
 */
export async function removeWorktree({ repoPath, worktreePath, branchName = '', deleteBranch = false, allowedRoot = '' }) {
  const root = resolveOptionalPath(repoPath)
  const wt = resolveOptionalPath(worktreePath)
  if (!root) {
    return { ok: true, skipped: true, reason: 'missing-repo-path', worktreePath: wt, worktreeRemoved: false, branchDeleted: false }
  }
  if (allowedRoot && (!wt || !isPathWithinRoot(wt, allowedRoot))) {
    return { ok: true, skipped: true, reason: 'outside-allowed-root', worktreePath: wt, worktreeRemoved: false, branchDeleted: false }
  }
  if (wt && existsSync(wt)) {
    const registered = await registeredWorktree(root, wt)
    if (!registered || registered.locked || !relative(canonicalPath(root), canonicalPath(wt))) {
      return { ok: false, worktreePath: wt, worktreeRemoved: false, branchDeleted: false }
    }
    cleanupBootstrapSymlinks(root, wt)
    const removed = await gitTry(['worktree', 'remove', '--force', wt], { cwd: root, timeoutMs: GIT_SLOW_TIMEOUT_MS })
    if (!removed.ok) return { ok: false, worktreePath: wt, worktreeRemoved: false, branchDeleted: false }
  } else {
    await gitTry(['worktree', 'prune'], { cwd: root })
  }
  // deleteBranch: true = force (-D); 'merged' = safe (-d, git refuses a branch with unmerged commits).
  let branchDeleted = false
  if (deleteBranch && branchName && !String(branchName).startsWith('-')) {
    const flag = deleteBranch === 'merged' ? '-d' : '-D'
    branchDeleted = (await gitTry(['branch', flag, '--end-of-options', String(branchName)], { cwd: root })).ok
  }
  return { ok: true, worktreePath: wt, worktreeRemoved: Boolean(wt) && !existsSync(wt), branchDeleted }
}

export async function removeWorktreeAfterMerge(root, wt, branch, sha, allowedRoot) {
  if (allowedRoot && !isPathWithinRoot(wt, allowedRoot)) throw new WorktreeSafetyError('目录不在受管范围内')
  if (!relative(canonicalPath(root), canonicalPath(wt))) throw new WorktreeSafetyError('不能移除项目仓库本身')
  await waitForIndex(wt)
  const check = async () => {
    const entry = await assertCardWorktree(root, wt, branch)
    if (entry.locked) throw new WorktreeSafetyError('Git 工作树已锁定')
    if (entry.head !== sha) throw new WorktreeSafetyError('工作树 HEAD 已变化')
  }
  await check()
  // Review tolerates some untracked caches. Removal must see all untracked files, even with status.showUntrackedFiles=no.
  const status = await gitTry(['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=none'], { cwd: wt })
  if (!status.ok) throw new WorktreeSafetyError('无法读取工作树状态')
  await check()
  // Only unlink the exact dependency links Git reported, and only after checking the entire list.
  const links = []
  for (const line of status.stdout.split('\0')) {
    if (!line) continue
    const rel = line.slice(3)
    if (!line.startsWith('?? ') || !isBootstrapSymlinkEntry(wt, rel, root)
        || relative(realpathSync(join(wt, rel)), realpathSync(join(root, rel)))) {
      throw new WorktreeSafetyError('工作树有未提交内容')
    }
    links.push(join(wt, rel))
  }
  for (const link of links) unlinkSync(link)
  const removed = await gitTry(['-c', 'status.showUntrackedFiles=all', 'worktree', 'remove', wt], { cwd: root, timeoutMs: GIT_SLOW_TIMEOUT_MS })
  if (!removed.ok || lstatSync(wt, { throwIfNoEntry: false })) throw new WorktreeSafetyError('Git 未能安全移除工作树')
}

export async function isWorktreeClean(worktreePath) {
  const wt = resolveOptionalPath(worktreePath)
  if (!wt) return false
  const res = await gitTry(['status', '--porcelain'], { cwd: wt })
  if (!res.ok) return false
  return res.stdout.trim().length === 0
}

export function isBootstrapSymlinkEntry(wt, relEntry, repoPath) {
  if (!repoPath || !relEntry) return false
  const cleaned = String(relEntry).replace(/^"|"$/g, '').replace(/\/$/, '')
  const name = basename(cleaned)
  if (!WORKTREE_BOOTSTRAP_LIMITS.depDirNames.includes(name)) return false
  const full = join(wt, cleaned)
  try {
    const lst = lstatSync(full)
    if (!lst.isSymbolicLink()) return false
    const rootReal = realpathSync(resolve(String(repoPath)))
    const rawTarget = resolve(dirname(full), readlinkSync(full))
    let realTarget = rawTarget
    try { realTarget = realpathSync(rawTarget) } catch {}
    return within(realTarget, rootReal)
  } catch {
    return false
  }
}

function isEphemeralCachePath(relEntry) {
  const cleaned = String(relEntry || '').replace(/^"|"$/g, '').replace(/\/$/, '')
  if (!cleaned) return false
  return cleaned.split(/[\\/]/).some(seg => EPHEMERAL_CACHE_SEGMENTS.has(seg))
}

export async function readWorktreeState(worktreePath, baseBranch = 'main', { repoPath = '', depsFrom = '' } = {}) {
  const wt = resolveOptionalPath(worktreePath)
  if (!wt || !existsSync(wt)) return { exists: false, clean: false, headSha: '', dirtyFiles: [], commitsAhead: 0 }
  const [headRes, statusRes, aheadRes] = await Promise.all([
    gitTry(['rev-parse', 'HEAD'], { cwd: wt }),
    gitTry(['status', '--porcelain'], { cwd: wt }),
    gitTry(['rev-list', '--count', `${baseBranch}..HEAD`], { cwd: wt }),
  ])
  const dirtyFiles = []
  if (statusRes.ok) {
    for (const line of statusRes.stdout.split('\n')) {
      if (!line) continue
      const statusCode = line.slice(0, 2)
      const filePart = line.slice(3).trim()
      if (!filePart) continue
      if (statusCode === '??' && ([repoPath, ...[depsFrom].flat()].some(from => isBootstrapSymlinkEntry(wt, filePart, from)) || isEphemeralCachePath(filePart))) continue
      dirtyFiles.push(filePart)
    }
  }
  return {
    exists: true,
    headSha: headRes.ok ? headRes.stdout.trim() : '',
    clean: statusRes.ok && dirtyFiles.length === 0,
    dirtyFiles,
    commitsAhead: aheadRes.ok ? Number(aheadRes.stdout.trim() || 0) : 0,
  }
}

export async function readReviewBinding(worktreePath, { repoPath = '', depsFrom = '' } = {}) {
  const state = await readWorktreeState(worktreePath, 'main', { repoPath, depsFrom })
  return {
    headSha: state.headSha,
    clean: state.clean,
    dirtyCount: state.dirtyFiles.length,
    dirtyFiles: state.dirtyFiles,
  }
}

/**
 * Lists file paths changed between two commit SHAs (`git diff --name-only --no-renames <from> <to> --`).
 * Returns `null` fail-closed when either SHA is invalid/missing or git cannot compare the two trees.
 */
export async function readChangedPathsBetweenCommits(worktreePath, fromSha, toSha, { repoPath = '' } = {}) {
  const from = String(fromSha || '').trim()
  const to = String(toSha || '').trim()
  if (!COMMIT_SHA_RE.test(from) || !COMMIT_SHA_RE.test(to)) return null
  if (from === to) return []
  const cwd = resolveOptionalPath(worktreePath) || resolveOptionalPath(repoPath)
  if (!cwd || !existsSync(cwd)) return null
  try {
    const { stdout } = await gitExec(['diff', '--name-only', '--no-renames', from, to, '--'], { cwd })
    return stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  } catch {
    return null
  }
}

export function reviewBindingProblem(todo, binding) {
  if (!todo?.reviewSha) return '缺少审查绑定提交 SHA（reviewSha），请先运行独立审查'
  if (!binding?.headSha) return '工作树状态不可读，请检查 worktree'
  if (!binding.clean) return `工作树存在 ${binding.dirtyCount} 处未提交改动，审查结论已过期，请提交后重新审查`
  if (binding.headSha !== todo.reviewSha) {
    return `工作树 HEAD (${binding.headSha.slice(0, 8)}) 与已审查提交 (${todo.reviewSha.slice(0, 8)}) 不一致，请重新审查`
  }
  return ''
}

export async function commitWorktreeChanges(worktreePath, message, { repoPath = '', branchName } = {}) {
  const wt = resolveOptionalPath(worktreePath)
  if (!wt || !existsSync(wt)) throw new WorktreeSafetyError(`工作树不存在: ${wt}`)
  if (branchName !== undefined && (!repoPath || !branchName)) throw new WorktreeSafetyError('缺少项目仓库或登记分支，无法核对工作树')
  const root = resolveOptionalPath(repoPath) || wt
  await waitForIndex(wt)
  const entry = await assertCardWorktree(root, wt, branchName)
  const branch = entry.branch.slice('refs/heads/'.length)
  if (repoPath) cleanupBootstrapSymlinks(repoPath, wt)
  const clean = (await readWorktreeState(wt, 'main', { repoPath })).clean
  const current = await assertCardWorktree(root, wt, branch)
  if (clean) return { committed: false, headSha: current.head }
  await gitExec(['add', '-A'], { cwd: wt, timeoutMs: GIT_SLOW_TIMEOUT_MS })
  await assertCardWorktree(root, wt, branch)
  const commitMsg = String(message || 'feat: commit worktree changes').trim()
  await gitExec(['commit', '-m', commitMsg], { cwd: wt, timeoutMs: GIT_SLOW_TIMEOUT_MS })
  const committed = await assertCardWorktree(root, wt, branch)
  return { committed: true, headSha: committed.head }
}

function parseNumstat(output) {
  const stats = new Map()
  for (const line of String(output || '').split('\n')) {
    if (!line.trim()) continue
    const [add, del, ...pathParts] = line.split('\t')
    const filePath = pathParts.join('\t').trim()
    if (!filePath) continue
    stats.set(filePath, {
      additions: add === '-' ? 0 : Number(add || 0),
      deletions: del === '-' ? 0 : Number(del || 0),
    })
  }
  return stats
}

function splitDiffByFile(unifiedDiff) {
  const map = new Map()
  const parts = String(unifiedDiff || '').split(/^diff --git /m)
  for (const chunk of parts) {
    if (!chunk.trim()) continue
    const firstLine = chunk.split('\n', 1)[0] || ''
    const m = firstLine.match(/^a\/(.+?)\s+b\/(.+)$/)
    const filePath = m ? m[2] : firstLine.trim()
    map.set(filePath, `diff --git ${chunk}`.trimEnd())
  }
  return map
}

async function resolveCommitSha(cwd, ref) {
  const raw = String(ref || '').trim()
  if (!raw || raw.includes('\0') || /\s/.test(raw)) return ''
  if (raw === 'HEAD') {
    const res = await gitTry(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd, timeoutMs: 10_000 })
    const sha = res.ok ? res.stdout.trim() : ''
    return FULL_OID_RE.test(sha) ? sha : ''
  }
  if (COMMIT_SHA_RE.test(raw)) {
    const res = await gitTry(['rev-parse', '--verify', '--quiet', `${raw}^{commit}`], { cwd, timeoutMs: 10_000 })
    const sha = res.ok ? res.stdout.trim() : ''
    return FULL_OID_RE.test(sha) ? sha : ''
  }
  if (raw.startsWith('-')) return ''
  let res = await gitTry(['rev-parse', '--verify', '--quiet', `refs/heads/${raw}^{commit}`], { cwd, timeoutMs: 10_000 })
  if (!res.ok) {
    res = await gitTry(['rev-parse', '--verify', '--quiet', '--end-of-options', `${raw}^{commit}`], { cwd, timeoutMs: 10_000 })
  }
  const sha = res.ok ? res.stdout.trim() : ''
  return FULL_OID_RE.test(sha) ? sha : ''
}

async function resolveMergeBase(cwd, shaA, shaB, faults) {
  if (!shaA || !shaB) return ''
  if (shaA === shaB) return shaA
  const res = await gitTry(['merge-base', shaA, shaB], { cwd, timeoutMs: 15_000, faults })
  const sha = res.ok ? res.stdout.trim() : ''
  return FULL_OID_RE.test(sha) ? sha : ''
}

async function isCommitAncestor(cwd, ancestorSha, descendantSha, faults) {
  if (!ancestorSha || !descendantSha) return false
  if (ancestorSha === descendantSha) return true
  const res = await gitTry(['merge-base', '--is-ancestor', ancestorSha, descendantSha], { cwd, timeoutMs: 15_000, faults })
  return res.ok
}

async function countCommitDivergence(cwd, leftSha, rightSha, faults) {
  if (!leftSha || !rightSha) return { left: 0, right: 0, ok: false }
  if (leftSha === rightSha) return { left: 0, right: 0, ok: true }
  const res = await gitTry(['rev-list', '--left-right', '--count', `${leftSha}...${rightSha}`], { cwd, timeoutMs: 15_000, faults })
  if (!res.ok) return { left: 0, right: 0, ok: false }
  const parts = res.stdout.trim().split(/\s+/)
  const left = Number(parts[0])
  const right = Number(parts[1])
  if (!Number.isFinite(left) || !Number.isFinite(right)) return { left: 0, right: 0, ok: false }
  return { left, right, ok: true }
}

async function isOnFirstParentChain(cwd, tipSha, targetSha, behindCount, faults) {
  if (!tipSha || !targetSha) return false
  if (tipSha === targetSha) return true
  const count = Math.max(1, Number(behindCount) || 1)
  if (count > MAX_FIRST_PARENT_SCAN) return true
  const res = await gitTry(['rev-list', '--first-parent', '-n', String(count + 1), tipSha], { cwd, timeoutMs: 15_000, faults })
  if (!res.ok) return true
  for (const line of res.stdout.split('\n')) {
    if (line.trim() === targetSha) return true
  }
  return false
}

// The tree of merging `headSha` into `baseSha`, computed in the object store: no worktree, index or ref is touched, and
// the same two commits always give the same tree. `tree` is '' when they conflict (`conflictFiles` says where) or Git
// could not tell (`conflictFiles` is empty). `autoMerged` lists the CHANGELOG files settled by changelog-merge.mjs.
async function computeMergeTree(cwd, baseSha, headSha) {
  const res = await gitTry(['merge-tree', '--write-tree', '--messages', '-z', baseSha, headSha], { cwd, timeoutMs: GIT_SLOW_TIMEOUT_MS })
  const fields = res.stdout.split('\0')
  if (res.ok && FULL_OID_RE.test(fields[0])) return { tree: fields[0], conflictFiles: [], detail: '', autoMerged: [] }
  if (res.error?.exitStatus !== 1 || !FULL_OID_RE.test(fields[0])) {
    const old = /usage: git merge-tree/i.test(res.stderr) ? '（需要 Git 2.38 或更高版本）' : ''
    return { tree: '', conflictFiles: [], detail: `${res.stderr.trim() || 'git merge-tree 没有给出结果'}${old}`, autoMerged: [] }
  }
  // "<mode> <oid> <stage>\t<path>" records up to an empty field, then "<n>", n paths, "<type>", "<message>" records.
  const files = new Map()
  let i = 1
  for (; fields[i]; i += 1) {
    const [, mode, oid, stage, path] = fields[i].match(/^(\d+) (\S+) (\d)\t([\s\S]*)$/) || []
    if (path) files.set(path, { ...files.get(path), [stage]: { mode, oid } })
  }
  const messages = []
  for (i += 1; Number(fields[i]) > 0; i += 3) {
    i += Number(fields[i])
    messages.push({ type: fields[i + 1], text: String(fields[i + 2] || '').trim() })
  }
  const settled = messages.every(({ type }) => !type.startsWith('CONFLICT') || type === 'CONFLICT (contents)')
    ? await settleChangelogConflicts(cwd, fields[0], files)
    : null
  if (settled) return { ...settled, conflictFiles: [], detail: '' }
  return { tree: '', conflictFiles: [...files.keys()], detail: messages.map(({ text }) => text).join('\n') || 'CONFLICT', autoMerged: [] }
}

// null unless every conflicted file is a CHANGELOG.md to which both sides only added entries.
async function settleChangelogConflicts(cwd, conflictedTree, files) {
  if (!files.size || ![...files].every(([path, stages]) => (
    isChangelogPath(path) && stages[1] && stages[2] && stages[3] && stages[1].mode === stages[2].mode && stages[2].mode === stages[3].mode
  ))) return null
  const dir = mkdtempSync(join(tmpdir(), 'ic-changelog-merge-'))
  try {
    const autoMerged = []
    const blobs = []
    for (const [path, stages] of files) {
      for (const stage of [1, 2, 3]) {
        const { stdout } = await gitExec(['cat-file', 'blob', stages[stage].oid], { cwd })
        if (stdout.includes('\ufffd')) return null // not UTF-8: writing it back would change it
        writeFileSync(join(dir, String(stage)), stdout)
      }
      // Exits with the number of conflicts.
      const res = await gitTry(['merge-file', '-p', '--diff3', `--marker-size=${CHANGELOG_MARKER_SIZE}`, '2', '1', '3'], { cwd: dir })
      const merged = res.ok || (res.error.exitStatus > 0 && res.error.exitStatus < 128) ? mergeChangelogEntries(res.stdout) : null
      if (!merged) return null
      const oid = (await gitExec(['hash-object', '-w', '--stdin'], { cwd, input: merged.text })).stdout.trim()
      blobs.push(`${stages[2].mode},${oid},${path}`)
      autoMerged.push({ path, fromBranch: merged.fromBranch, fromBase: merged.fromBase })
    }
    const env = { ...buildAugmentedEnv(), GIT_INDEX_FILE: join(dir, 'index') }
    await gitExec(['read-tree', conflictedTree], { cwd, env })
    await gitExec(['update-index', ...blobs.flatMap(blob => ['--cacheinfo', blob])], { cwd, env })
    const tree = (await gitExec(['write-tree'], { cwd, env })).stdout.trim()
    return FULL_OID_RE.test(tree) ? { tree, autoMerged } : null
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function checkMergeTreeConflict(cwd, baseTipSha, headSha) {
  const unknown = { mergeable: null, conflictFiles: [], conflictCount: 0 }
  if (!baseTipSha || !headSha) return unknown
  const { tree, conflictFiles } = await computeMergeTree(cwd, baseTipSha, headSha).catch(() => ({ tree: '', conflictFiles: [] }))
  if (tree) return { tree, mergeable: true, conflictFiles: [], conflictCount: 0 }
  if (!conflictFiles.length) return unknown
  return { mergeable: false, conflictFiles: conflictFiles.slice(0, MAX_DRIFT_CONFLICT_FILES), conflictCount: conflictFiles.length }
}

// Read exactly the local blob of the computed tree. Older Git versions may ignore GIT_NO_LAZY_FETCH;
// disallow every transport as well. Missing objects must not trigger a fetch or a read from another checkout.
const localObjectsEnv = () => ({ ...buildAugmentedEnv(), GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_NO_REPLACE_OBJECTS: '1' })

async function readTreeFile(repoPath, tree, path) {
  if (!repoPath || !FULL_OID_RE.test(tree)) return null
  const res = await gitTry(['cat-file', 'blob', `${tree}:${path}`], { cwd: repoPath, env: localObjectsEnv() })
  return res.ok ? res.stdout : null
}

export const readTreePackageJson = (repoPath, tree) => readTreeFile(repoPath, tree, 'package.json')

// What a commit or tree says never changes, so each is asked once.
const manifestTrees = new Map()
const MANIFEST_TREES_KEPT = 500

/** #573 Whether a commit or tree has the test runner that answers with a run manifest (run-manifest.mjs). */
export async function hasRunManifest(repoPath, treeish) {
  if (!repoPath || !FULL_OID_RE.test(treeish)) return false
  const key = `${repoPath}\0${treeish}`
  if (manifestTrees.has(key)) return manifestTrees.get(key)
  const res = await gitTry(['ls-tree', '--full-tree', '--name-only', treeish, '--', ...RUN_MANIFEST_FILES], { cwd: repoPath, env: localObjectsEnv() })
  // A Git that was killed or never started has not answered. Taking that for a no would drop the check.
  if (!res.ok && typeof res.error.exitCode !== 'number') throw res.error
  if (!res.ok) return false
  const found = res.stdout.split('\n').filter(Boolean).length === RUN_MANIFEST_FILES.length
  if (manifestTrees.size >= MANIFEST_TREES_KEPT) manifestTrees.delete(manifestTrees.keys().next().value)
  manifestTrees.set(key, found)
  return found
}

/**
 * #573 What a full run of `headSha` has to cover, read from Git and not from the runner: { headSha, tree, files, knownSkips }.
 * Null when the project is not bound to the run manifest, that is when neither the commit nor the base branch has the
 * runner that writes one. The base counts, so that a card cannot drop the check for itself.
 */
export async function readFullRunDuty({ repoPath, headSha, baseSha = '' }) {
  const onBase = await hasRunManifest(repoPath, baseSha)
  if (!onBase && !await hasRunManifest(repoPath, headSha)) return null
  const run = args => gitExec(args, { cwd: repoPath, env: localObjectsEnv() })
  const tree = (await run(['rev-parse', '--verify', `${headSha}^{tree}`])).stdout.trim()
  const listed = (await run(['ls-tree', '-r', '-z', '--full-tree', '--name-only', headSha, '--', 'test'])).stdout.split('\0')
  return {
    headSha,
    tree,
    files: listed.filter(file => DEFAULT_TEST_FILE_RE.test(file)),
    knownSkips: parseKnownSkips(await readTreeFile(repoPath, onBase ? baseSha : headSha, KNOWN_SKIPS_FILE)),
  }
}

function shortCommitSha(sha) {
  return sha ? String(sha).slice(0, 8) : ''
}

export function formatBaseBranchDriftNotice(drift) {
  if (!drift || !drift.available) return ''
  const base = String(drift.baseBranch || 'main').trim() || 'main'
  const diffRef = shortCommitSha(drift.diffBaseSha)
  const recRef = shortCommitSha(drift.recordedBaseSha)
  const headRef = shortCommitSha(drift.headSha)
  if (drift.status === 'merged' || drift.alreadyMerged) {
    if (Number(drift.behind || 0) > 0) {
      return `当前分支提交（${headRef}）已合入基准分支 ${base}（领先 0 提交，${base} 此后又前进 ${drift.behind} 提交，无未合入改动）`
    }
    const advanceNote = recRef && recRef !== headRef && Number(drift.baseAdvanced || 0) > 0
      ? `，自基线 ${recRef} 前进 ${drift.baseAdvanced} 提交`
      : ''
    return `当前分支与基准分支 ${base} 指向同一提交（${headRef}${advanceNote}，无未合入提交）`
  }
  if (drift.status === 'behind') {
    const cumulative = drift.recordedBaseSha && Number(drift.baseAdvanced || 0) > Number(drift.behind || 0)
      ? `（自建卡基线 ${recRef} 累计前进 ${drift.baseAdvanced} 提交）`
      : ''
    const diffNote = diffRef ? `；差异对比基于 ${diffRef}（不含 ${base} 新增改动）` : ''
    return `基准分支 ${base} 已前进 ${drift.behind} 提交${cumulative}（当前分支落后 ${drift.behind} 提交、领先 0 提交），建议同步/合并 ${base}${diffNote}`
  }
  if (drift.status === 'diverged') {
    const cumulative = drift.recordedBaseSha && Number(drift.baseAdvanced || 0) > Number(drift.behind || 0)
      ? `自建卡基线 ${recRef} 累计前进 ${drift.baseAdvanced} 提交；`
      : ''
    const rewoundPart = Number(drift.baseRewound || 0) > 0 && recRef
      ? `相对建卡基线 ${recRef} 回退 ${drift.baseRewound} 提交；`
      : ''
    let conflictClause = ''
    let action = `建议同步/合并 ${base} 以降低合入冲突风险`
    if (drift.mergeable === false) {
      const files = Array.isArray(drift.conflictFiles) ? drift.conflictFiles : []
      const shown = files.slice(0, 5)
      const total = Math.max(shown.length, Number(drift.conflictCount || 0))
      const fileList = shown.length
        ? `：${shown.join('、')}${total > shown.length ? ` 等 ${total} 个文件` : ''}`
        : ''
      conflictClause = `，预检合并存在冲突${fileList}`
      action = `建议先在工作树同步/合并 ${base} 解决冲突后再过门禁与审查`
    } else if (drift.mergeable === true) {
      // #365 The merge gate tests the merged result, so the branch gains nothing from pulling the base in, and a
      // reviewed branch would lose its review.
      conflictClause = '，预检合并无冲突'
      action = `合入时内核会对合并后的结果跑全量测试，无需为此同步 ${base}`
    }
    const diffNote = diffRef ? `；差异对比基于 ${diffRef}` : ''
    return `基准分支 ${base} 已前进 ${drift.behind} 提交（${cumulative}${rewoundPart}当前分支落后 ${drift.behind} 提交、领先 ${drift.ahead} 提交${conflictClause}），${action}${diffNote}`
  }
  if (drift.status === 'base_rewound') {
    const diffNote = diffRef ? `，差异对比继续基于 ${diffRef}` : ''
    return `基准分支 ${base} 相对建卡基线 ${recRef} 已回退 ${drift.baseRewound} 提交（当前分支领先 ${drift.ahead} 提交）${diffNote}`
  }
  return ''
}

export function formatBaseBranchDriftSummary(drift) {
  if (!drift || !drift.available) return ''
  const notice = drift.notice || formatBaseBranchDriftNotice(drift)
  if (notice) return notice
  const base = String(drift.baseBranch || 'main').trim() || 'main'
  const diffRef = shortCommitSha(drift.diffBaseSha)
  const recRef = shortCommitSha(drift.recordedBaseSha)
  const headRef = shortCommitSha(drift.headSha)
  if (drift.status === 'synced') {
    return `基准分支 ${base} 自基线 ${recRef || diffRef} 前进 ${drift.baseAdvanced} 提交，当前分支已同步（落后 0 提交、领先 ${drift.ahead} 提交；差异对比基于 ${diffRef}）`
  }
  if (drift.status === 'ahead') {
    return `当前分支领先基准分支 ${base} ${drift.ahead} 提交（落后 0 提交；差异对比基于 ${diffRef}）`
  }
  return `当前分支与基准分支 ${base} 持平（${headRef}）`
}

export function compactBaseBranchDrift(drift) {
  if (!drift || !drift.available) return null
  return {
    baseBranch: drift.baseBranch || 'main',
    recordedBaseSha: drift.recordedBaseSha || '',
    baseTipSha: drift.baseTipSha || '',
    headSha: drift.headSha || '',
    mergeBaseSha: drift.mergeBaseSha || '',
    diffBaseSha: drift.diffBaseSha || '',
    diffBaseSource: drift.diffBaseSource || 'fallback',
    ahead: Number(drift.ahead || 0),
    behind: Number(drift.behind || 0),
    baseAdvanced: Number(drift.baseAdvanced || 0),
    baseRewound: Number(drift.baseRewound || 0),
    alreadyMerged: Boolean(drift.alreadyMerged),
    status: drift.status || 'unavailable',
    needsSync: Boolean(drift.needsSync),
    mergeable: drift.mergeable ?? null,
    conflictFiles: Array.isArray(drift.conflictFiles) ? drift.conflictFiles.slice(0, MAX_DRIFT_CONFLICT_FILES) : [],
    conflictCount: Number(drift.conflictCount || 0),
    notice: String(drift.notice || ''),
  }
}

/**
 * Keeps the result of one key for `ttlMs`, at most `max` keys (the oldest goes first). The promise itself is kept, so
 * concurrent callers of a key share one computation. A result that rejects, or that `keep` refuses, is dropped at once.
 */
export function createShortLivedCache({ ttlMs, max, keep = () => true, now = () => Date.now() }) {
  const entries = new Map()
  return (key, compute) => {
    const hit = entries.get(key)
    if (hit && now() - hit.at < ttlMs) return hit.promise
    const entry = { at: now(), promise: compute() }
    entries.delete(key) // a renewed key is the newest again
    entries.set(key, entry)
    if (entries.size > max) entries.delete(entries.keys().next().value)
    const drop = () => { if (entries.get(key) === entry) entries.delete(key) }
    entry.promise.then(value => { if (!keep(value)) drop() }, drop)
    return entry.promise
  }
}

const cachedBaseDrift = createShortLivedCache({ ttlMs: DRIFT_CACHE_TTL_MS, max: DRIFT_CACHE_MAX, keep: ({ complete }) => complete })

/**
 * Inspect how a card worktree relates to its base branch and recorded baseSha (strictly non-mutating:
 * never merges, rebases, resets, or pushes). Computes ahead/behind commit counts, chooses a diff base
 * (`recordedBaseSha` or `mergeBaseSha`) that never turns commits on `baseBranch` into fake deletions,
 * and runs a non-destructive `git merge-tree --write-tree` conflict pre-check when the branches diverge.
 *
 * #444 HEAD, the base tip and the recorded base are resolved on every call. Only what follows from those commits is
 * cached, so a new commit on either side is seen at once.
 */
export async function inspectBaseBranchDrift({
  repoPath = '',
  worktreePath = '',
  baseBranch = 'main',
  baseSha = '',
  checkConflict = true,
  onMergeTree = null,
} = {}) {
  const wt = resolveOptionalPath(worktreePath)
  const root = resolveOptionalPath(repoPath)
  const base = String(baseBranch || 'main').trim() || 'main'
  const unavailable = {
    available: false,
    baseBranch: base,
    recordedBaseSha: '',
    baseTipSha: '',
    headSha: '',
    mergeBaseSha: '',
    diffBaseSha: '',
    diffBaseSource: 'fallback',
    ahead: 0,
    behind: 0,
    baseAdvanced: 0,
    baseRewound: 0,
    alreadyMerged: false,
    status: 'unavailable',
    needsSync: false,
    mergeable: null,
    conflictFiles: [],
    conflictCount: 0,
    notice: '',
    summary: '',
  }
  if (!wt || !existsSync(wt)) return unavailable

  const cleanBaseSha = COMMIT_SHA_RE.test(String(baseSha || '').trim()) ? String(baseSha).trim() : ''
  const [headSha, baseTipSha, recordedBaseSha] = await Promise.all([
    resolveCommitSha(wt, 'HEAD'),
    resolveCommitSha(wt, base).then(sha => sha || (root ? resolveCommitSha(root, base) : '')),
    resolveCommitSha(wt, cleanBaseSha),
  ])
  if (!headSha) return unavailable

  const key = [root || wt, baseTipSha, recordedBaseSha, headSha, base, checkConflict].join('\0')
  const { drift, mergeTree } = await cachedBaseDrift(key, () => (
    computeBaseDrift({ wt, base, baseTipSha, recordedBaseSha, headSha, checkConflict, unavailable })
  ))
  // Keep the already computed tree out of public drift records, including on a cache hit.
  if (mergeTree) onMergeTree?.(mergeTree)
  return { ...drift, conflictFiles: [...drift.conflictFiles] } // callers never share an object with the cache
}

// `complete` is false when a Git command gave no answer: the drift then holds fallback values and must not be reused.
async function computeBaseDrift({ wt, base, baseTipSha, recordedBaseSha, headSha, checkConflict, unavailable }) {
  const faults = []
  const [mergeBaseSha, recordedIsAncestorOfHead, headVsBase, recVsBase] = await Promise.all([
    resolveMergeBase(wt, baseTipSha, headSha, faults),
    isCommitAncestor(wt, recordedBaseSha, headSha, faults),
    countCommitDivergence(wt, baseTipSha, headSha, faults),
    countCommitDivergence(wt, recordedBaseSha, baseTipSha, faults),
  ])
  const recordedIsAncestorOfMergeBase = await isCommitAncestor(wt, recordedBaseSha, mergeBaseSha, faults)

  // Pick the safest diff base commit:
  // - When the branch has not synced newer baseBranch (recordedBaseSha === mergeBaseSha), both agree.
  // - When the branch merged/rebased newer baseBranch (recordedBaseSha < mergeBaseSha), use mergeBaseSha
  //   so other people's commits merged from baseBranch are not shown as this card's changes.
  // - When baseBranch was rewound/reset (recordedBaseSha not ancestor of mergeBaseSha, but still ancestor of HEAD),
  //   keep recordedBaseSha so pre-card commits are not pulled into this card's diff.
  // - When recordedBaseSha is absent (legacy cards), use mergeBaseSha (three-dot diff base) instead of baseTipSha.
  let diffBaseSha = ''
  let diffBaseSource = 'fallback'
  if (recordedBaseSha && mergeBaseSha) {
    if (recordedBaseSha === mergeBaseSha) {
      diffBaseSha = mergeBaseSha
      diffBaseSource = 'base_sha'
    } else if (recordedIsAncestorOfMergeBase) {
      diffBaseSha = mergeBaseSha
      diffBaseSource = 'merge_base'
    } else if (recordedIsAncestorOfHead) {
      diffBaseSha = recordedBaseSha
      diffBaseSource = 'base_sha'
    } else {
      diffBaseSha = mergeBaseSha
      diffBaseSource = 'merge_base'
    }
  } else if (mergeBaseSha) {
    diffBaseSha = mergeBaseSha
    diffBaseSource = 'merge_base'
  } else if (recordedBaseSha) {
    diffBaseSha = recordedBaseSha
    diffBaseSource = 'base_sha'
  } else {
    diffBaseSha = baseTipSha || headSha
    diffBaseSource = 'fallback'
  }

  if (!baseTipSha) {
    const partial = {
      ...unavailable,
      available: true,
      recordedBaseSha,
      headSha,
      diffBaseSha,
      diffBaseSource,
      status: recordedBaseSha && recordedBaseSha !== headSha ? 'ahead' : 'up_to_date',
    }
    return { drift: { ...partial, summary: formatBaseBranchDriftSummary(partial) }, complete: !faults.length }
  }

  const behind = headVsBase.ok ? headVsBase.left : 0
  const ahead = headVsBase.ok ? headVsBase.right : 0

  let baseAdvanced = behind
  let baseRewound = 0
  if (recVsBase.ok) {
    baseRewound = recVsBase.left
    baseAdvanced = recVsBase.right
  }

  let alreadyMerged = false
  if (ahead === 0 && mergeBaseSha === headSha) {
    if (headSha !== baseTipSha) {
      const onFirstParent = await isOnFirstParentChain(wt, baseTipSha, headSha, behind, faults)
      if (!onFirstParent) alreadyMerged = true
    } else if (recordedBaseSha && headSha !== recordedBaseSha && recordedIsAncestorOfHead) {
      alreadyMerged = true
    }
  }

  let status = 'up_to_date'
  if (alreadyMerged) {
    status = 'merged'
  } else if (ahead > 0 && behind > 0) {
    status = 'diverged'
  } else if (behind > 0 && ahead === 0) {
    status = 'behind'
  } else if (ahead > 0 && behind === 0) {
    if (baseRewound > 0) status = 'base_rewound'
    else if (baseAdvanced > 0) status = 'synced'
    else status = 'ahead'
  } else if (baseRewound > 0) {
    status = 'base_rewound'
  } else {
    status = 'up_to_date'
  }

  let mergeable = null
  let mergeTree = ''
  let conflictFiles = []
  let conflictCount = 0
  let conflictKnown = true
  if (status === 'diverged') {
    if (checkConflict) {
      const check = await checkMergeTreeConflict(wt, baseTipSha, headSha)
      mergeTree = check.tree || ''
      mergeable = check.mergeable
      conflictFiles = check.conflictFiles
      conflictCount = check.conflictCount
      conflictKnown = mergeable !== null
    }
  } else if (status === 'up_to_date' || status === 'ahead' || status === 'synced' || status === 'merged') {
    mergeable = true
  } else if (status === 'base_rewound' && behind === 0) {
    mergeable = true
  }

  const result = {
    available: true,
    baseBranch: base,
    recordedBaseSha,
    baseTipSha,
    headSha,
    mergeBaseSha,
    diffBaseSha,
    diffBaseSource,
    ahead,
    behind,
    baseAdvanced,
    baseRewound,
    alreadyMerged,
    status,
    needsSync: behind > 0 && !alreadyMerged,
    mergeable,
    conflictFiles,
    conflictCount,
    notice: '',
    summary: '',
  }
  result.notice = formatBaseBranchDriftNotice(result)
  result.summary = formatBaseBranchDriftSummary(result)
  return { drift: result, mergeTree, complete: !faults.length && conflictKnown }
}

export async function captureWorktreeSnapshot({ repoPath = '', worktreePath, baseBranch = 'main', baseSha = '' }) {
  const wt = resolveOptionalPath(worktreePath)
  if (!wt || !existsSync(wt)) {
    return { diffs: [], diffStat: { files: 0, additions: 0, deletions: 0 }, headSha: '', clean: true, baseDrift: null }
  }
  const baseDrift = await inspectBaseBranchDrift({ repoPath, worktreePath: wt, baseBranch, baseSha })
  const headSha = baseDrift.headSha || await resolveCommitSha(wt, 'HEAD')
  const ref = baseDrift.diffBaseSha || baseSha || baseBranch || 'HEAD'

  // Committed + unstaged tracked diff relative to the resolved diff base (baseSha / merge-base),
  // never the moved tip of baseBranch, so concurrent commits on main never appear as fake deletions.
  const [nameStatusRes, numstatRes, patchRes, untrackedRes] = await Promise.all([
    gitTry(['diff', '--name-status', ref], { cwd: wt }),
    gitTry(['diff', '--numstat', ref], { cwd: wt }),
    gitTry(['diff', '--unified=3', ref], { cwd: wt }),
    gitTry(['ls-files', '--others', '--exclude-standard'], { cwd: wt }),
  ])

  const statMap = parseNumstat(numstatRes.stdout)
  const hunkMap = splitDiffByFile(patchRes.stdout)
  const entries = []
  const seen = new Set()

  for (const line of String(nameStatusRes.stdout || '').split('\n')) {
    if (!line.trim()) continue
    const cols = line.split('\t')
    const status = cols[0]?.trim() || 'M'
    const filePath = (cols[2] || cols[1] || '').trim()
    if (!filePath || seen.has(filePath)) continue
    seen.add(filePath)
    const st = statMap.get(filePath) || { additions: 0, deletions: 0 }
    entries.push({
      path: filePath,
      status,
      additions: st.additions,
      deletions: st.deletions,
      hunk: hunkMap.get(filePath) || '',
    })
  }

  for (const filePath of String(untrackedRes.stdout || '').split('\n').map(s => s.trim()).filter(Boolean)) {
    if (seen.has(filePath)) continue
    const full = join(wt, filePath)
    try {
      const lst = lstatSync(full)
      if (lst.isSymbolicLink()) continue
      if (!lst.isFile()) continue
      const content = lst.size <= 32_768 ? readFileSync(full, 'utf8') : ''
      const lineCount = content ? content.split('\n').length : 0
      const hunk = content
        ? `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${lineCount} @@\n${content.split('\n').map(l => `+${l}`).join('\n')}`
        : ''
      entries.push({ path: filePath, status: 'A', additions: lineCount, deletions: 0, hunk })
      seen.add(filePath)
    } catch {}
  }

  const budgeted = applyDiffBudget(clampDiffs(entries))
  const totalAdditions = budgeted.reduce((acc, d) => acc + Number(d.additions || 0), 0)
  const totalDeletions = budgeted.reduce((acc, d) => acc + Number(d.deletions || 0), 0)
  const clean = await isWorktreeClean(wt)
  const diffStat = {
    files: budgeted.length,
    additions: totalAdditions,
    deletions: totalDeletions,
    ...(baseDrift.available ? {
      diffBaseSha: baseDrift.diffBaseSha,
      diffBaseSource: baseDrift.diffBaseSource,
      baseTipSha: baseDrift.baseTipSha,
      baseBehind: baseDrift.behind,
      baseAhead: baseDrift.ahead,
      baseAdvanced: baseDrift.baseAdvanced,
      baseRewound: baseDrift.baseRewound,
      baseDriftStatus: baseDrift.status,
    } : {}),
  }

  return {
    diffs: budgeted,
    diffStat,
    headSha,
    clean,
    repoPath: repoPath ? resolve(String(repoPath)) : '',
    baseDrift,
  }
}

const MAX_HANDOFF_LOG_COMMITS = 50

/**
 * Strictly read-only incremental review handoff inspection between a previous reviewed commit
 * (`prevHeadSha`) and current `HEAD` (or `headSha`).
 * - Linear progression (`prevHeadSha` is an ancestor of `headSha`): returns `git log --oneline prev..HEAD`
 *   and `git diff --stat prev..HEAD`.
 * - Branch rewrite / rebase / amend (`prevHeadSha` exists but is not an ancestor of `headSha`): computes
 *   `git range-diff` (when common/recorded bases are resolvable) plus net `git diff --stat prev HEAD` and
 *   an explicit explanation so the reviewer knows history changed.
 * - Unreachable `prevHeadSha` (e.g. GC'd after rewrite) or identical SHA: returns an explicit status & note.
 */
export async function inspectIncrementalReviewHandoff({
  worktreePath = '',
  prevHeadSha = '',
  headSha = '',
  baseSha = '',
  diffBaseSha = '',
} = {}) {
  const wt = resolveOptionalPath(worktreePath)
  const cleanPrev = String(prevHeadSha || '').trim()
  const empty = {
    available: false,
    status: 'none',
    prevHeadSha: '',
    headSha: '',
    commitCount: 0,
    commits: '',
    diffStat: '',
    rangeDiff: '',
    rangeDiffAvailable: false,
    rewritten: false,
    note: '',
  }
  if (!wt || !existsSync(wt) || !cleanPrev) return empty

  const resolvedHead = (headSha && await resolveCommitSha(wt, headSha)) || await resolveCommitSha(wt, 'HEAD')
  if (!resolvedHead) return empty
  const shortHead = shortCommitSha(resolvedHead)

  const resolvedPrev = COMMIT_SHA_RE.test(cleanPrev) ? await resolveCommitSha(wt, cleanPrev) : ''
  const shortPrev = shortCommitSha(resolvedPrev || cleanPrev)
  if (!resolvedPrev) {
    return {
      ...empty,
      available: true,
      status: 'missing_prev',
      prevHeadSha: cleanPrev,
      headSha: resolvedHead,
      rewritten: true,
      note: `上轮审查提交 ${shortPrev} 在当前仓库中已不可达（可能发生历史重写或对象清理），无法计算 ${shortPrev}..HEAD 增量，请基于对比基线进行全量核对。`,
    }
  }

  if (resolvedPrev === resolvedHead) {
    return {
      ...empty,
      available: true,
      status: 'unchanged',
      prevHeadSha: resolvedPrev,
      headSha: resolvedHead,
      note: `当前 HEAD (${shortHead}) 与上轮审查提交 (${shortPrev}) 相同，期间无新增提交。`,
    }
  }

  const linear = await isCommitAncestor(wt, resolvedPrev, resolvedHead)
  if (linear) {
    const countRes = await gitTry(['rev-list', '--count', `${resolvedPrev}..${resolvedHead}`], { cwd: wt, timeoutMs: 15_000 })
    const logRes = await gitTry(['log', '--oneline', '-n', String(MAX_HANDOFF_LOG_COMMITS), `${resolvedPrev}..${resolvedHead}`], { cwd: wt, timeoutMs: 15_000 })
    const statRes = await gitTry(['diff', '--stat', `${resolvedPrev}..${resolvedHead}`], { cwd: wt, timeoutMs: 15_000 })
    const commits = logRes.ok ? logRes.stdout.trim() : ''
    const diffStat = statRes.ok ? statRes.stdout.trim() : ''
    const parsedCount = countRes.ok ? Number(countRes.stdout.trim()) : NaN
    const commitCount = Number.isFinite(parsedCount) && parsedCount >= 0
      ? parsedCount
      : (commits ? commits.split('\n').filter(Boolean).length : 0)
    return {
      available: true,
      status: 'incremental',
      prevHeadSha: resolvedPrev,
      headSha: resolvedHead,
      commitCount,
      commits,
      diffStat,
      rangeDiff: '',
      rangeDiffAvailable: false,
      rewritten: false,
      note: `自上轮审查提交 ${shortPrev} 至当前 HEAD ${shortHead} 新增 ${commitCount} 个提交（基线连续，可先对照下方增量提交与文件统计核验返工修复）。`,
    }
  }

  // History was rewritten or diverged (e.g. git commit --amend / rebase / reset).
  const mergeBasePrevHead = await resolveMergeBase(wt, resolvedPrev, resolvedHead)
  const resolvedRecordedBase = COMMIT_SHA_RE.test(String(baseSha || '').trim()) ? await resolveCommitSha(wt, baseSha) : ''
  const resolvedDiffBase = COMMIT_SHA_RE.test(String(diffBaseSha || '').trim()) ? await resolveCommitSha(wt, diffBaseSha) : ''

  let oldBase = ''
  if (resolvedRecordedBase && await isCommitAncestor(wt, resolvedRecordedBase, resolvedPrev)) {
    oldBase = resolvedRecordedBase
  } else if (mergeBasePrevHead) {
    oldBase = mergeBasePrevHead
  }

  let newBase = ''
  if (resolvedDiffBase && await isCommitAncestor(wt, resolvedDiffBase, resolvedHead)) {
    newBase = resolvedDiffBase
  } else if (resolvedRecordedBase && await isCommitAncestor(wt, resolvedRecordedBase, resolvedHead)) {
    newBase = resolvedRecordedBase
  } else if (mergeBasePrevHead) {
    newBase = mergeBasePrevHead
  }

  let rangeDiff = ''
  let rangeDiffAvailable = false
  if (oldBase && newBase) {
    const rdRes = await gitTry(
      ['range-diff', '--no-color', `${oldBase}..${resolvedPrev}`, `${newBase}..${resolvedHead}`],
      { cwd: wt, timeoutMs: 20_000 },
    )
    if (rdRes.ok && rdRes.stdout.trim()) {
      rangeDiff = rdRes.stdout.trim()
      rangeDiffAvailable = true
    }
  }

  const netStatRes = await gitTry(['diff', '--stat', resolvedPrev, resolvedHead], { cwd: wt, timeoutMs: 15_000 })
  const diffStat = netStatRes.ok ? netStatRes.stdout.trim() : ''
  let commits = ''
  let commitCount = 0
  if (newBase && newBase !== resolvedHead) {
    const countRes = await gitTry(['rev-list', '--count', `${newBase}..${resolvedHead}`], { cwd: wt, timeoutMs: 15_000 })
    const logRes = await gitTry(['log', '--oneline', '-n', String(MAX_HANDOFF_LOG_COMMITS), `${newBase}..${resolvedHead}`], { cwd: wt, timeoutMs: 15_000 })
    commits = logRes.ok ? logRes.stdout.trim() : ''
    const parsedCount = countRes.ok ? Number(countRes.stdout.trim()) : NaN
    commitCount = Number.isFinite(parsedCount) && parsedCount >= 0
      ? parsedCount
      : (commits ? commits.split('\n').filter(Boolean).length : 0)
  }

  const note = rangeDiffAvailable
    ? `检测到分支历史相对上轮审查提交 ${shortPrev} 已重写/分叉（${shortPrev} 不再是 ${shortHead} 的祖先），已提供 range-diff 与净变更统计，请结合全量对比基线复核。`
    : `检测到分支历史相对上轮审查提交 ${shortPrev} 已重写/分叉（${shortPrev} 不再是 ${shortHead} 的祖先），且 range-diff 不可用或为空；已附两提交间净变更统计，请务必结合对比基线做全量复核。`

  return {
    available: true,
    status: 'rewritten',
    prevHeadSha: resolvedPrev,
    headSha: resolvedHead,
    commitCount,
    commits,
    diffStat,
    rangeDiff,
    rangeDiffAvailable,
    rewritten: true,
    note,
  }
}

export class MergeVerificationError extends Error {
  constructor(message, outcome = 'failed') {
    super(message)
    this.name = 'MergeVerificationError'
    this.outcome = outcome
  }
}

export function classifyMergeOutcome(errOrText) {
  const text = String(errOrText?.stderr || errOrText?.message || errOrText || '')
  if (/CONFLICT|Automatic merge failed|fix conflicts/i.test(text)) return 'conflict'
  if (/uncommitted changes|Your local changes to the following files would be overwritten/i.test(text)) return 'dirty_main'
  if (/not something we can merge|unknown revision|pathspec .* did not match/i.test(text)) return 'branch_missing'
  if (/diverged|non-fast-forward/i.test(text)) return 'diverged'
  return 'failed'
}

export async function isCommitMergedInto(repoPath, sha, targetBranch = 'main') {
  const root = resolveOptionalPath(repoPath)
  if (!root || !sha) return false
  const res = await gitTry(['merge-base', '--is-ancestor', String(sha), String(targetBranch)], { cwd: root })
  return res.ok
}

export async function deleteMergedBranch(repoPath, branchName) {
  const root = resolveOptionalPath(repoPath)
  if (!root || !branchName) return false
  const res = await gitTry(['branch', '-d', String(branchName)], { cwd: root })
  return res.ok
}

export async function readBranchTip(repoPath, branch) {
  if (!repoPath || !branch) return ''
  const ref = `refs/heads/${branch}^{commit}`
  const res = await gitTry(['rev-parse', '--verify', '--quiet', ref], { cwd: repoPath, timeoutMs: 10_000 })
  return res.ok ? res.stdout.trim() : ''
}

async function assertMainClean(root) {
  await waitForIndex(root)
  if (!await isWorktreeClean(root)) {
    throw new MergeVerificationError('主仓库存在未提交改动，拒绝自动合并，请先清理主工作区', 'dirty_main')
  }
}

export function describeAutoMerged(autoMerged, baseBranch = 'main') {
  return (autoMerged || []).map(({ path, fromBranch, fromBase }) => (
    `${path} 两侧各自新增的条目已自动合并（本分支 ${fromBranch} 条在前，${baseBranch} ${fromBase} 条在后）`
  )).join('；')
}

/**
 * #365 The merge commit of `headSha` into the base branch, built before anything is tested or moved: the merge gate
 * runs on `tree`, and mergeWorktreeBranch lands `sha` itself. Only the object store is written; a candidate nobody
 * lands is garbage for Git to collect. `headTree` is the tree of the branch alone; equal to `tree` when the base
 * branch adds nothing. A dirty main worktree and a conflict throw here, before a test run is spent on them.
 *
 * #367 `onto` is the candidate of another branch that lands together with this one, right before it: the merge commit
 * then sits on top of that candidate. `parentSha` is what it was merged into, `baseSha` always the tip of the base
 * branch below all of them.
 */
export async function buildMergeCandidate({ repoPath, baseBranch = 'main', branchName = '', headSha, commitMessage = '', onto = null }) {
  const root = resolveOptionalPath(repoPath)
  await assertMainClean(root)
  const baseSha = onto ? onto.baseSha : await readBranchTip(root, baseBranch)
  if (!baseSha) throw new MergeVerificationError(`无法读取基准分支 refs/heads/${baseBranch}`, 'failed')
  const treeOf = async sha => (await gitExec(['rev-parse', '--verify', `${sha}^{tree}`], { cwd: root })).stdout.trim()
  const headTree = await treeOf(headSha)
  // Nothing to land: the base branch stays where it is, so there is no merged result to test either.
  const parentSha = onto ? onto.sha : baseSha
  if (await isCommitAncestor(root, headSha, parentSha)) {
    return { sha: parentSha, tree: onto ? onto.tree : headTree, baseSha, parentSha, headSha, headTree, autoMerged: [] }
  }
  const { tree, conflictFiles, detail, autoMerged } = await computeMergeTree(root, parentSha, headSha)
  if (!tree) {
    const outcome = conflictFiles.length ? 'conflict' : 'failed'
    throw new MergeVerificationError(`合并分支 ${branchName} 到 ${baseBranch} 失败（${outcome}）: ${detail}`, outcome)
  }
  const message = [
    String(commitMessage || `Merge branch '${branchName}' into ${baseBranch}`).trim(),
    describeAutoMerged(autoMerged, baseBranch),
  ].filter(Boolean).join('\n\n')
  // commit-tree ignores commit.gpgSign, which `git merge` honours.
  const sign = (await gitTry(['config', '--type=bool', 'commit.gpgsign'], { cwd: root })).stdout.trim() === 'true' ? ['-S'] : []
  const { stdout } = await gitExec(['commit-tree', ...sign, tree, '-p', parentSha, '-p', headSha], { cwd: root, input: `${message}\n` })
  return { sha: stdout.trim(), tree, baseSha, parentSha, headSha, headTree, autoMerged }
}

// Under the kernel's worktrees root, beside the card worktrees: `merge-<todo id>`.
export const MERGE_WORKTREE_PREFIX = 'merge-'

/** Remove the candidate worktrees a killed kernel left behind. Only at startup: nothing is being tested then. */
export async function sweepMergeCandidates(worktreesRoot) {
  let names = []
  try { names = readdirSync(worktreesRoot) } catch { return }
  for (const name of names.filter(n => n.startsWith(MERGE_WORKTREE_PREFIX))) {
    const worktreePath = join(worktreesRoot, name)
    const common = (await gitTry(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: worktreePath })).stdout.trim()
    if (!common) continue
    await removeWorktree({ repoPath: basename(common) === '.git' ? dirname(common) : common, worktreePath, allowedRoot: worktreesRoot })
  }
}

/**
 * A detached, disposable worktree of a merge candidate for its test run. Dependencies the cards in it installed for
 * themselves (`depsFrom`, their worktrees) come before those of the main repository.
 */
export async function checkoutMergeCandidate({ repoPath, worktreePath, sha, depsFrom = '', allowedRoot = '' }) {
  const root = resolveOptionalPath(repoPath)
  await discardMergeCandidate({ repoPath: root, worktreePath, depsFrom, allowedRoot })
  mkdirSync(dirname(worktreePath), { recursive: true })
  await gitExec(['worktree', 'add', '--detach', worktreePath, sha], { cwd: root, timeoutMs: GIT_SLOW_TIMEOUT_MS })
  for (const from of [depsFrom, root].flat()) if (from) bootstrapWorktreeDependencies(from, worktreePath)
}

export async function discardMergeCandidate({ repoPath, worktreePath, depsFrom = '', allowedRoot = '' }) {
  for (const from of [depsFrom].flat()) if (from && existsSync(from)) cleanupBootstrapSymlinks(from, worktreePath)
  return removeWorktree({ repoPath, worktreePath, allowedRoot })
}

// Everything that has to hold for one card before its branch may land: the worktree is clean and its HEAD, the
// registered branch and the tested, reviewed and confirmed commits are all the same one. Returns the branch tip.
async function verifyLandingBranch(root, base, { worktreePath, branchName, commitMessage = '', expectedGateSha = '', expectedReviewSha = '', confirmedHeadSha = '' }) {
  const wt = resolveOptionalPath(worktreePath)
  let worktreeHead = ''
  if (wt) {
    if (!existsSync(wt)) throw new MergeVerificationError('工作树不存在，无法核对 HEAD', 'diverged')
    const state = await readWorktreeState(wt, base, { repoPath: root })
    if (!state.headSha) throw new MergeVerificationError('无法读取工作树 HEAD', 'diverged')
    if (!state.clean) {
      if (expectedReviewSha) throw new MergeVerificationError('工作树在审查后产生了未提交改动，请提交并重新审查后再合入', 'diverged')
      if (expectedGateSha || confirmedHeadSha) throw new MergeVerificationError('工作树存在未提交改动，请提交并重新测试后再合入', 'diverged')
      await commitWorktreeChanges(wt, commitMessage || `feat: commit ${branchName}`, { repoPath: root, branchName })
    }
    worktreeHead = (await gitExec(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: wt })).stdout.trim()
  } else if (expectedReviewSha || expectedGateSha || confirmedHeadSha) {
    throw new MergeVerificationError('缺少工作树，无法核对 HEAD', 'diverged')
  }

  const branchHead = await readBranchTip(root, branchName)
  if (!branchHead) throw new MergeVerificationError(`无法读取登记分支 refs/heads/${branchName}`, 'branch_missing')
  if ([worktreeHead, expectedGateSha, expectedReviewSha, confirmedHeadSha].some(sha => sha && sha !== branchHead)) {
    const short = sha => sha ? String(sha).slice(0, 12) : '无'
    throw new MergeVerificationError(
      `登记分支 ${branchName} (${short(branchHead)})、工作树 HEAD (${short(worktreeHead)})、测试门禁 (${short(expectedGateSha)})、审查 (${short(expectedReviewSha)})`
        + (confirmedHeadSha ? `、未审确认 (${short(confirmedHeadSha)})` : '') + ' 不一致，拒绝合入',
      'diverged',
    )
  }
  return branchHead
}

/** Land one branch, see mergeWorktreeBranches. Without a candidate the merge commit is built here. */
export async function mergeWorktreeBranch({ repoPath, baseBranch = 'main', deleteBranchAfterMerge = false, allowedRoot = '', ...landing }) {
  const [merged] = await mergeWorktreeBranches({ repoPath, baseBranch, deleteBranchAfterMerge, allowedRoot, landings: [landing] })
  return merged
}

/**
 * Land one or more branches on the base branch with a single fast-forward. Each of `landings` names a card's worktree,
 * branch and expected commits and, in `candidate`, its merge commit; with several of them each candidate was built onto
 * the one before (buildMergeCandidate), so the last one contains them all. Every branch is checked before the base
 * branch moves, and the base branch moves once: either all of them land, in the state that was tested, or none.
 * Returns one result per landing, in order. `mergeCommitSha` is the merge commit of that very branch.
 */
export async function mergeWorktreeBranches({ repoPath, baseBranch = 'main', landings, deleteBranchAfterMerge = false, allowedRoot = '' }) {
  const root = resolveOptionalPath(repoPath)
  const base = String(baseBranch || 'main').trim() || 'main'
  const cars = landings.map(landing => ({ ...landing, branchName: String(landing.branchName || '').trim() }))
  if (!root || !cars.length || cars.some(car => !car.branchName)) throw new MergeVerificationError('mergeWorktreeBranch: repoPath 和 branchName 必填', 'failed')

  await assertMainClean(root)
  for (const car of cars) {
    const { branchName } = car
    car.branchHead = await verifyLandingBranch(root, base, car)
    car.candidate ||= await buildMergeCandidate({ repoPath: root, baseBranch: base, branchName, headSha: car.branchHead, commitMessage: car.commitMessage })
    if (car.candidate.headSha !== car.branchHead) {
      throw new MergeVerificationError(`待落仓的合并结果对应提交 ${car.candidate.headSha.slice(0, 12)}，不是当前分支 ${car.branchHead.slice(0, 12)}，拒绝合入`, 'diverged')
    }
  }
  const strays = cars.slice(1).filter((car, i) => car.candidate.parentSha !== cars[i].candidate.sha || car.candidate.baseSha !== cars[0].candidate.baseSha)
  if (strays.length) throw new MergeVerificationError(`分支 ${strays[0].branchName} 的合并提交不在前一张卡的合并提交之上，拒绝合入`, 'failed')
  const { baseSha } = cars[0].candidate
  const tipSha = cars.at(-1).candidate.sha
  const names = cars.map(({ branchName }) => branchName).join('、')

  let originalRef = ''
  let originalWasBranch = false
  const symRes = await gitTry(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: root })
  if (symRes.ok && symRes.stdout.trim()) {
    originalRef = symRes.stdout.trim()
    originalWasBranch = true
  } else {
    const revRes = await gitTry(['rev-parse', 'HEAD'], { cwd: root })
    if (revRes.ok && revRes.stdout.trim()) {
      originalRef = revRes.stdout.trim()
      originalWasBranch = false
    }
  }
  const needRestore = Boolean(originalRef && (!originalWasBranch || originalRef !== base))

  try {
    await gitExec(['checkout', base], { cwd: root, timeoutMs: GIT_SLOW_TIMEOUT_MS })
    // #365 The merge commit exists already, on top of baseSha. A fast-forward to it lands exactly the tree that was
    // tested, or nothing: Git refuses once the base branch has any other commit.
    const readTip = async () => (await gitExec(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: root })).stdout.trim()
    const assertBaseUnmoved = tip => {
      if (tip === baseSha) return
      throw new MergeVerificationError(`基准分支 ${base} 已从 ${baseSha.slice(0, 8)} 变为 ${tip.slice(0, 8)}，未合入`, 'base_moved')
    }
    assertBaseUnmoved(await readTip())
    const mergeRes = await gitTry(['merge', '--ff-only', tipSha], { cwd: root, timeoutMs: GIT_SLOW_TIMEOUT_MS })
    if (!mergeRes.ok) {
      assertBaseUnmoved(await readTip())
      const detail = [mergeRes.stdout, mergeRes.error?.stderr].map(s => String(s || '').trim()).filter(Boolean).join('\n') || mergeRes.stderr
      const outcome = classifyMergeOutcome(detail)
      throw new MergeVerificationError(`合并分支 ${names} 到 ${base} 失败（${outcome}）: ${detail}`, outcome)
    }

    for (const car of cars) {
      if (!await isCommitMergedInto(root, car.branchHead, base)) {
        throw new MergeVerificationError(`合并校验失败：提交 ${car.branchHead.slice(0, 8)} 未成为 ${base} 的祖先`, 'failed')
      }
    }

    // All of them have landed. What cannot be tidied up now is reported as left behind, not as a failed merge.
    for (const car of deleteBranchAfterMerge ? cars : []) {
      const wt = resolveOptionalPath(car.worktreePath)
      try {
        if (wt) {
          await removeWorktreeAfterMerge(root, wt, car.branchName, car.branchHead, allowedRoot)
          car.worktreeRemoved = true
        }
        if (originalRef !== car.branchName && await readBranchTip(root, car.branchName) === car.branchHead) {
          car.branchDeleted = await deleteMergedBranch(root, car.branchName)
        }
      } catch (err) {
        car.cleanupNote = err instanceof WorktreeSafetyError ? err.message : '无法确认工作树状态'
      }
    }
  } finally {
    if (needRestore) {
      const restoreArgs = originalWasBranch ? ['checkout', originalRef] : ['checkout', '--detach', originalRef]
      await gitTry(restoreArgs, { cwd: root })
    }
  }

  return cars.map(({ branchName, branchHead, candidate, worktreeRemoved = false, branchDeleted = false, cleanupNote }) => ({
    ok: true,
    outcome: 'merged',
    baseBranch: base,
    branchName,
    branchHead,
    mergeCommitSha: candidate.sha,
    worktreeRemoved,
    branchDeleted,
    ...(cleanupNote ? { cleanupNote } : {}),
    ...(candidate.autoMerged.length ? { autoMerged: candidate.autoMerged } : {}),
  }))
}

// ---- Read-only repository browsing ----
function assertInsideRepo(repoPath, relPath = '') {
  const root = realpathSync(resolve(String(repoPath || '')))
  const target = resolve(root, String(relPath || ''))
  if (!within(target, root)) {
    throw new Error('拒绝访问仓库目录之外的路径')
  }
  if (existsSync(target)) {
    const realTarget = realpathSync(target)
    if (!within(realTarget, root)) {
      throw new Error('拒绝访问仓库目录之外的路径')
    }
  }
  return { root, target }
}

function normalizeTrackedRelPath(relPath) {
  const raw = String(relPath ?? '')
  if (!raw || raw.includes('\0')) throw new Error('拒绝访问非法文件路径')
  if (isAbsolute(raw) || raw.startsWith('/') || raw.startsWith('\\')) {
    throw new Error('拒绝访问绝对路径')
  }
  const posix = raw.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!posix || posix.startsWith('-')) {
    throw new Error(`拒绝访问非法文件路径: ${relPath}`)
  }
  const segs = posix.split('/')
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error('拒绝访问仓库目录之外的路径')
    }
  }
  if (segs[0] === '.git' || (process.platform === 'win32' && segs[0].toLowerCase() === '.git')) throw new Error('拒绝访问 .git 目录')
  return segs.join('/')
}

async function assertSafeGitRef(repoPath, ref) {
  const raw = String(ref || '').trim()
  if (!raw) return ''
  if (raw.startsWith('-') || raw.includes('\0') || /\s/.test(raw)) {
    throw new Error(`非法的 Git 引用: ${ref}`)
  }
  if (raw === 'HEAD') return raw
  const branchCheck = await gitTry(['check-ref-format', '--branch', raw], { cwd: repoPath })
  if (branchCheck.ok) return raw
  const fullCheck = await gitTry(['check-ref-format', raw], { cwd: repoPath })
  if (fullCheck.ok) return raw
  throw new Error(`非法的 Git 分支或引用: ${ref}`)
}

export async function inspectProjectRepoReadOnly(repoPath) {
  const info = await inspectRepo(repoPath)
  if (!info.isGitRepo) return info
  const branches = await listProjectBranches(info.repoPath)
  const commits = await listProjectCommits(info.repoPath, { limit: 10 })
  return { ...info, branches, recentCommits: commits }
}

export async function listProjectBranches(repoPath) {
  const res = await gitTry(['branch', '--format=%(refname:short)\t%(HEAD)\t%(objectname:short)'], { cwd: repoPath })
  if (!res.ok) return []
  return res.stdout.split('\n').filter(Boolean).map(line => {
    const [name, head, sha] = line.split('\t')
    return { name: String(name || '').trim(), current: head === '*', sha: String(sha || '').trim() }
  })
}

// The repository browser is a read-only view of HEAD (file contents come from `git show HEAD:<path>`), so the tree lists
// exactly what HEAD tracks. Untracked caches (.pytest_cache, .ruff_cache, build output …) no longer eat the entry
// budget. A folder that is not itself a repository root (no git, nested inside another repo) or a repo without a
// commit yet falls back to the filesystem walk, minus common cache directories.
const TREE_FALLBACK_SKIP = new Set([
  '.git', 'node_modules', '.pytest_cache', '.ruff_cache', '.mypy_cache', '__pycache__', '.venv', '.tox', '.cache', '.DS_Store',
])

function realpathNative(p) {
  const fn = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync
  return fn(p)
}

function listHeadTreeEntries(root, base) {
  const env = buildAugmentedEnv()
  const run = args => execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 64 * 1024 * 1024,
  })
  let top = ''
  try {
    const rawTop = run(['rev-parse', '--show-toplevel']).trim()
    if (!rawTop) return null
    top = realpathNative(rawTop)
  } catch {
    return null
  }
  let rootReal = root
  try { rootReal = realpathNative(root) } catch {}
  if (relative(top, rootReal) !== '') return null
  let out = ''
  try { out = run(['--literal-pathspecs', 'ls-tree', '-r', '-t', '-l', '-z', '--full-tree', 'HEAD', ...(base ? ['--', base] : [])]) } catch { return null }
  const rows = []
  for (const rec of out.split('\0')) {
    if (!rec) continue
    const tab = rec.indexOf('\t')
    if (tab < 0) continue
    const [mode, type, , size] = rec.slice(0, tab).trim().split(/\s+/)
    const path = rec.slice(tab + 1)
    if (base && !path.startsWith(`${base}/`)) continue
    if (mode === '120000') continue // tracked symlinks stay hidden, like the filesystem walk
    rows.push({ path, type: type === 'blob' ? 'file' : 'dir', size: Number(size) || 0 })
  }
  return rows
}

function buildHeadTree(rows, base, depth, maxEntries) {
  const children = new Map()
  for (const row of rows) {
    const rel = base ? row.path.slice(base.length + 1) : row.path
    const parts = rel.split('/')
    if (parts.length > depth || parts.includes('.git') || parts.includes('node_modules')) continue
    const parent = parts.slice(0, -1).join('/')
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent).push({ name: parts.at(-1), rel, ...row })
  }
  let count = 0
  const walk = (parent, currentDepth) => {
    const list = (children.get(parent) || []).slice()
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'dir' ? -1 : 1)))
    const out = []
    for (const ent of list) {
      if (count >= maxEntries) break
      count += 1
      if (ent.type === 'dir') {
        out.push({ name: ent.name, path: ent.path, type: 'dir', children: currentDepth < depth ? walk(ent.rel, currentDepth + 1) : [] })
      } else {
        out.push({ name: ent.name, path: ent.path, type: 'file', size: ent.size })
      }
    }
    return out
  }
  return walk('', 1)
}

export function listProjectTree(repoPath, relPath = '', { depth = 2, maxEntries = 300 } = {}) {
  const { root, target } = assertInsideRepo(repoPath, relPath)
  if (!existsSync(target)) throw new Error(`路径不存在: ${relPath}`)
  const base = relative(root, target).split(sep).join('/')
  const maxDepth = Math.max(1, Number(depth) || 2)
  const budget = Math.max(1, Number(maxEntries) || 300)
  const headRows = listHeadTreeEntries(root, base)
  if (headRows) {
    return { root, path: base, source: 'head', entries: buildHeadTree(headRows, base, maxDepth, budget) }
  }
  let count = 0

  function walk(dir, currentDepth) {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return [] }
    entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : (a.isDirectory() ? -1 : 1)))
    const out = []
    for (const ent of entries) {
      if (count >= budget) break
      if (TREE_FALLBACK_SKIP.has(ent.name)) continue
      if (ent.isSymbolicLink()) continue
      const full = join(dir, ent.name)
      let realFull = ''
      try {
        realFull = realpathSync(full)
      } catch {
        continue
      }
      if (!within(realFull, root)) continue
      const rel = relative(root, full).split(sep).join('/')
      count += 1
      if (ent.isDirectory()) {
        out.push({
          name: ent.name,
          path: rel,
          type: 'dir',
          children: currentDepth < maxDepth ? walk(full, currentDepth + 1) : [],
        })
      } else {
        let size = 0
        try { size = statSync(full).size } catch {}
        out.push({ name: ent.name, path: rel, type: 'file', size })
      }
    }
    return out
  }

  return { root, path: base, source: 'filesystem', entries: walk(target, 1) }
}

export function readProjectFile(repoPath, relPath, { maxBytes = 128_000 } = {}) {
  if (!relPath) throw new Error('relPath 不能为空')
  const normalized = normalizeTrackedRelPath(relPath)
  const root = realpathSync(resolve(String(repoPath || '')))
  const env = buildAugmentedEnv()

  let lsOut = ''
  try {
    lsOut = execFileSync('git', ['--literal-pathspecs', 'ls-tree', '-z', 'HEAD', '--', normalized], {
      cwd: root,
      env,
      encoding: 'utf8',
      windowsHide: true,
    })
  } catch (err) {
    throw new Error(`无法读取仓库提交索引: ${err?.message || err}`)
  }

  const entry = lsOut.split('\0').find(Boolean) || ''
  if (!entry) {
    throw new Error(`文件不存在或未被 HEAD 跟踪: ${relPath}`)
  }
  const meta = entry.split('\t')[0] || ''
  const [mode, objType] = meta.split(' ')
  if (mode === '120000' || objType !== 'blob') {
    throw new Error(`拒绝读取符号链接或非普通文件: ${relPath}`)
  }

  let buf
  try {
    buf = execFileSync('git', ['show', `HEAD:${normalized}`], {
      cwd: root,
      env,
      maxBuffer: Math.max(maxBytes * 2, 32 * 1024 * 1024),
      windowsHide: true,
    })
  } catch (err) {
    throw new Error(`读取已跟踪文件失败: ${err?.message || err}`)
  }

  const truncated = buf.length > maxBytes
  const slice = truncated ? buf.subarray(0, maxBytes) : buf
  const isBinary = slice.includes(0)
  return {
    path: normalized,
    size: buf.length,
    truncated,
    isBinary,
    content: isBinary ? '' : slice.toString('utf8'),
  }
}

export async function listProjectCommits(repoPath, { limit = 30, branch = '' } = {}) {
  const lim = Math.max(1, Math.min(200, Number(limit) || 30))
  const args = ['log', '-n', String(lim), '--pretty=format:%H%x1f%h%x1f%an%x1f%at%x1f%s']
  if (branch) {
    const safeBranch = await assertSafeGitRef(repoPath, branch)
    args.push('--end-of-options', safeBranch, '--')
  }
  const res = await gitTry(args, { cwd: repoPath })
  if (!res.ok) return []
  return res.stdout.split('\n').filter(Boolean).map(line => {
    const [sha, shortSha, author, unixSec, subject] = line.split('\x1f')
    return {
      sha: sha || '',
      shortSha: shortSha || '',
      author: author || '',
      timestamp: Number(unixSec || 0) * 1000,
      subject: subject || '',
    }
  })
}

export async function readProjectCommitDiff(repoPath, sha) {
  const ref = String(sha || '').trim()
  if (!ref || !/^[0-9a-fA-F]{4,40}$/.test(ref)) throw new Error(`无效的提交 SHA: ${sha}`)
  const showRes = await gitExec(['show', '--unified=3', '--stat', ref], { cwd: repoPath })
  const numstatRes = await gitTry(['show', '--numstat', '--format=', ref], { cwd: repoPath })
  const patchRes = await gitTry(['show', '--format=', '--unified=3', ref], { cwd: repoPath })
  const statMap = parseNumstat(numstatRes.stdout)
  const hunkMap = splitDiffByFile(patchRes.stdout)
  const diffs = []
  for (const [filePath, hunk] of hunkMap.entries()) {
    const st = statMap.get(filePath) || { additions: 0, deletions: 0 }
    diffs.push({ path: filePath, status: 'M', additions: st.additions, deletions: st.deletions, hunk })
  }
  return {
    sha: ref,
    summary: showRes.stdout.split('\n').slice(0, 12).join('\n'),
    diffs: applyDiffBudget(clampDiffs(diffs)),
  }
}

export async function searchProjectFiles(repoPath, query, { limit = 50 } = {}) {
  const q = String(query || '').trim()
  if (!q) return []
  const lim = Math.max(1, Math.min(200, Number(limit) || 50))
  const res = await gitTry(['grep', '-n', '-I', '-F', '--max-count', '5', '--', q], { cwd: repoPath })
  if (!res.ok) return []
  const matches = []
  for (const line of res.stdout.split('\n')) {
    if (!line) continue
    const first = line.indexOf(':')
    const second = first >= 0 ? line.indexOf(':', first + 1) : -1
    if (first < 0 || second < 0) continue
    matches.push({
      path: line.slice(0, first),
      line: Number(line.slice(first + 1, second) || 0),
      text: line.slice(second + 1).slice(0, 300),
    })
    if (matches.length >= lim) break
  }
  return matches
}
