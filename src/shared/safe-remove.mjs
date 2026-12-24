// #150 the general-purpose removal primitive of the hygiene code (kernel sweeps and the test / render helpers alike).
// Two removals have their own, narrower path: kernel logs (log-retention.mjs) and orphan worktrees (removeWorktree).
// Kept dependency-free apart from the temp registry's path helper, so test helpers copied into a fake worktree
// (render-lock tests) can load it without the Git engine.
import { lstat, readdir, realpath, rm, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { canonicalPath } from './temp-registry.mjs'

export function within(target, root) {
  const rel = relative(root, target)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
}

/** { contain, inside }: a target that contains (or is) a `contain` path, or lies inside an `inside` path, is refused. */
export function makeProtection({ contain = [], inside = [] } = {}) {
  const canon = list => [...new Set((list || []).filter(Boolean).map(p => canonicalPath(p)).filter(Boolean))]
  return { contain: canon(contain), inside: canon(inside) }
}

export function protectedReason(realTarget, protect) {
  for (const p of protect?.contain || []) if (within(p, realTarget)) return 'protected-contains'
  for (const p of protect?.inside || []) if (within(realTarget, p)) return 'protected-inside'
  return ''
}

/** For paths built from an already resolved root. A changed parent must not redefine the allowed root. */
export async function canonicalPathProblem(path) {
  try { return await realpath(path) === path ? '' : 'outside-root' } catch { return 'realpath-failed' }
}

/** Apparent size of a tree without following symlinks; `budget.entries` bounds the walk (then approx: true). */
export async function pathBytes(p, budget = { entries: 200_000 }) {
  let bytes = 0
  let approx = false
  const walk = async q => {
    if (budget.entries <= 0) { approx = true; return }
    budget.entries -= 1
    let st
    try { st = await lstat(q) } catch { return }
    if (st.isDirectory()) {
      let names = []
      try { names = await readdir(q) } catch { return }
      for (const n of names) {
        if (budget.entries <= 0) { approx = true; break }
        await walk(join(q, n))
      }
    } else if (!st.isSymbolicLink()) {
      bytes += st.size
    }
  }
  await walk(p)
  return { bytes, approx }
}

/**
 * Remove `target` only if it is a direct child of `root` after resolving real paths, is not a symlink, has the
 * expected type and is not protected. rm() never follows symlinks inside the tree (links are unlinked, their
 * targets untouched). With protect.requireCanonical, the supplied path must stay canonical through the size walk.
 * Returns { removed, wouldRemove?, bytes, approx?, reason?, error? }; never throws.
 */
export async function safeRemove(target, { root, protect, dryRun = false, expect = 'any', budget } = {}) {
  let st
  try { st = await lstat(target) } catch (err) { return { removed: false, bytes: 0, reason: err?.code === 'ENOENT' ? 'gone' : 'stat-failed' } }
  if (st.isSymbolicLink()) return { removed: false, bytes: 0, reason: 'symlink' }
  if (expect === 'dir' && !st.isDirectory()) return { removed: false, bytes: 0, reason: 'not-directory' }
  if (expect === 'file' && !st.isFile()) return { removed: false, bytes: 0, reason: 'not-file' }
  let realRoot
  let realTarget
  try {
    realRoot = await realpath(root)
    realTarget = await realpath(target)
  } catch {
    return { removed: false, bytes: 0, reason: 'realpath-failed' }
  }
  if (dirname(realTarget) !== realRoot || realTarget === realRoot) return { removed: false, bytes: 0, reason: 'outside-root' }
  if (protect?.requireCanonical && realTarget !== target) return { removed: false, bytes: 0, reason: 'outside-root' }
  const why = protectedReason(realTarget, protect)
  if (why) return { removed: false, bytes: 0, reason: why }
  const size = st.isDirectory() ? await pathBytes(realTarget, budget) : { bytes: st.size, approx: false }
  if (protect?.requireCanonical && st.isDirectory()) {
    const reason = await canonicalPathProblem(target)
    if (reason) return { removed: false, bytes: 0, reason }
  }
  const sized = { bytes: size.bytes, ...(size.approx ? { approx: true } : {}) }
  if (dryRun) return { removed: false, wouldRemove: true, ...sized }
  try {
    if (st.isDirectory()) await rm(realTarget, { recursive: true, force: true, maxRetries: 2 })
    else await unlink(realTarget)
  } catch (err) {
    return { removed: false, ...sized, reason: 'remove-failed', error: String(err?.code || err?.message || err) }
  }
  return { removed: true, ...sized }
}
