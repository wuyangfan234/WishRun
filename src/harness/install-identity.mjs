// #229 Which installation a command launches right now, without running it.
//
// A long-lived ACP process keeps the code it was started from. To follow the CLI installed on this host the kernel
// has to notice that the next launch would run something else: `claude update` repoints a symlink at a new version
// directory, `npm install -g` replaces a package directory, an installer renames a new binary over the old one.
// The identity is the chain the launch resolves through:
//   • the launcher's real path (symlinks followed) with its device, inode, size and mtime;
//   • the target of a two-line forwarding script (`exec "/abs/path" "$@"`), read statically, never evaluated;
//   • the package.json of the package the launcher is a `bin` of, with its version: an npm upgrade can leave an
//     identical launcher file behind, and a tarball's files can carry one fixed mtime;
//   • the content digest of small files in that chain (scripts, package.json): a rewrite of the same size counts.
// ctime is left out: renaming an unchanged file away and back, or a chmod, is not another installation (#137).
// Nothing here spawns, and nothing is cached across a change of any stat it reads.
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

const SMALL_FILE_BYTES = 65536n
const PACKAGE_JSON_BYTES = 524288n
const PACKAGE_LEVELS = 3
const VERSION_RE = /^v?\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/
// Linux kernels < 6.13 and coarse filesystems share one timestamp tick across rapid same-size in-place rewrites
// ("racily clean" files). Only trust a cached digest once the file's ctime is strictly older than this window.
const CACHE_SETTLE_NS = 2_000_000_000n

// One read per settled file state. The key includes ctime, so any later write to a settled file is read again.
const smallFiles = new Map() // real path -> { key, digest, text }
const SMALL_FILES_MAX = 256

/** Forget every cached read (tests). */
export function clearInstallIdentityCache() {
  smallFiles.clear()
}

const fields = (path, st) => [path, ...[st.dev, st.ino, st.size, st.mtimeNs].map(String)]

function readSmall(path, st, limit = SMALL_FILE_BYTES) {
  if (!st.isFile() || st.size > limit) return null
  const key = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
  const settled = BigInt(Date.now()) * 1_000_000n - st.ctimeNs >= CACHE_SETTLE_NS
  if (settled) {
    const hit = smallFiles.get(path)
    if (hit?.key === key) return hit
  } else {
    smallFiles.delete(path)
  }
  let text
  try { text = readFileSync(path, 'utf8') } catch { return null }
  const entry = { key, digest: createHash('sha256').update(text).digest('hex'), text }
  if (settled) {
    if (smallFiles.size >= SMALL_FILES_MAX) smallFiles.delete(smallFiles.keys().next().value)
    smallFiles.set(path, entry)
  }
  return entry
}

/** Target of a forwarding script: only a literal absolute `exec` with argument forwarding. Never evaluates shell. */
export function forwardingTarget(script) {
  const match = /^#!\/bin\/(?:ba)?sh\r?\nexec (?:"([^"$`\\]+)"|(\/[\w./+-]+)) "\$@"\s*$/.exec(String(script || ''))
  const command = match?.[1] || match?.[2]
  return command && isAbsolute(command) ? command : ''
}

// The package a launcher file belongs to: the nearest package.json (a few levels up) whose `bin` names this file.
// A package.json that merely sits above the file (a checkout, a monorepo root) is not its installation.
function owningPackage(real) {
  let dir = dirname(real)
  for (let level = 0; level < PACKAGE_LEVELS; level++) {
    const file = join(dir, 'package.json')
    let st
    try { st = statSync(file, { bigint: true }) } catch { st = null }
    if (st?.isFile()) {
      const read = readSmall(file, st, PACKAGE_JSON_BYTES)
      let pkg = null
      try { pkg = read ? JSON.parse(read.text) : null } catch {}
      const bins = typeof pkg?.bin === 'string' ? [pkg.bin] : pkg?.bin && typeof pkg.bin === 'object' ? Object.values(pkg.bin) : []
      const owns = bins.some(b => typeof b === 'string' && relative(resolve(dir, b), real) === '')
      if (owns) {
        const version = typeof pkg.version === 'string' && pkg.version.length <= 80 && VERSION_RE.test(pkg.version) ? pkg.version.replace(/^v/, '') : ''
        return { file, st, digest: read.digest, name: typeof pkg.name === 'string' ? pkg.name.slice(0, 200) : '', version }
      }
      // An unrelated package.json ends the search: a file is not the bin of a package further out.
      return null
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/**
 * Identity of the installation `path` launches: `{ id, real, version, packageName }`.
 *   id       sha256 of the launch chain; '' when `path` does not resolve to a regular file (missing, mid-replacement);
 *   real     the launcher's real path;
 *   version  the owning package's version when the launcher is an npm `bin`; '' otherwise (ask the CLI: cli-version.mjs).
 */
export function installIdentity(path) {
  const none = { id: '', real: '', version: '', packageName: '' }
  if (!path || typeof path !== 'string') return none
  try {
    const real = realpathSync.native(path)
    const st = statSync(real, { bigint: true })
    if (!st.isFile()) return none
    const parts = [fields(real, st)]
    const script = readSmall(real, st)
    if (script) parts.push(script.digest)
    let owner = real
    const target = script ? forwardingTarget(script.text) : ''
    if (target) {
      try {
        const targetReal = realpathSync.native(target)
        const targetStat = statSync(targetReal, { bigint: true })
        if (targetStat.isFile()) {
          parts.push(fields(targetReal, targetStat))
          const body = readSmall(targetReal, targetStat)
          if (body) parts.push(body.digest)
          owner = targetReal
        } else parts.push(['target', target, 'not-a-file'])
      } catch { parts.push(['target', target, 'missing']) }
    }
    const pkg = owningPackage(owner)
    if (pkg) parts.push(fields(pkg.file, pkg.st), pkg.digest)
    return {
      id: createHash('sha256').update(JSON.stringify(parts)).digest('hex'),
      real,
      version: pkg?.version || '',
      packageName: pkg?.name || '',
    }
  } catch { return none }
}
