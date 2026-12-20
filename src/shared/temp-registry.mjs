// #150 ownership registry for temporary directories that WishRun code creates outside its own data directory.
//
// Producers (test helpers, the render helper, the gate runner) register each temp root they create right after
// creating it: one small JSON entry in a registry directory that sits next to the registered path, i.e.
//   <temp root>/infinite-code-temp-registry-<uid>/<hash>.json
//     { v, owner, kind, path, pid, holders: [{ pid, group }], createdAt, worktree, todoId }
// so whoever sweeps <temp root> later (the kernel's startup / daily hygiene sweep, a card reaching a terminal state)
// can tell which leftovers are ours and whether anything still uses them, even after an abort or SIGKILL.
//
// Holders: every process that uses the path — the test process that created a render root, the browser it launched
// into it (group: true = the whole POSIX process group, so Chromium's helpers count after its main process is gone),
// a kernel started on it. Registering an already registered path adds holders, it never replaces them; the entry
// keeps the dir while ANY holder runs. `pid` mirrors the first holder; an entry without `holders` (older format)
// has that single pid as its only holder. One writer per path: the producer process registers its own children.
//
// An entry is only a claim. The sweeper (src/core/hygiene.mjs) still requires the registered path to be a direct,
// non-symlink child of the root the registry lives in, its name to match the kind's naming rule, no live holder and
// no live kernel lock inside before it removes anything. Registration never throws: a failed registration only
// means the leftover is merely reported — a name is never proof of ownership.
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isProcessAlive } from '../lock.mjs'

const UID = typeof process.getuid === 'function' ? process.getuid() : 'local'
export const TEMP_OWNER = 'infinite-code'
export const TEMP_REGISTRY_DIRNAME = `infinite-code-temp-registry-${UID}`
export const TEMP_REGISTRY_KINDS = Object.freeze(['test-temp', 'render-root', 'chrome-singleton', 'gate-shim', 'script-temp'])

// Names this repository gives its own temp roots: node's mkdtemp appends exactly six [A-Za-z0-9] characters to an
// `infinite-code-` / `ic-` / `wishrun-` prefix. Only a classification for reports and the registry's naming check: an
// unregistered entry with such a name is reported (unconfirmed-name), never removed — anyone can pick the shape.
export const OWNED_TEMP_NAME = /^(?:infinite-code|ic|wishrun)-(?:[A-Za-z0-9_-]*-)?[A-Za-z0-9]{6}$/
// Chromium's process-singleton directory (SingletonSocket / SingletonCookie) in the system temp directory.
export const CHROME_SINGLETON_NAME = /^\.?(?:com\.google\.chrome\.for\.testing|com\.google\.Chrome|org\.chromium\.Chromium)\.[A-Za-z0-9]{6}$/
// Never swept by name: the render lock namespaces (#143, tidied by their own helper), this registry, and the
// persistent npx cache an engine adapter reuses across launches.
export const EXCLUDED_TEMP_NAME = /^(?:infinite-code-render-|infinite-code-temp-registry-|ic-npx-cache-)/
// Family prefixes that are reported (never removed) when the name is not one of the shapes above.
export const TEMP_FAMILY_PREFIX = /^(?:infinite-code|ic|wishrun)[-.]/

/** The naming rule a registered path of `kind` must satisfy before it may be removed. */
export function nameAllowedForKind(kind, name) {
  const n = String(name || '')
  if (kind === 'chrome-singleton') return CHROME_SINGLETON_NAME.test(n)
  if (!TEMP_REGISTRY_KINDS.includes(kind)) return false
  return OWNED_TEMP_NAME.test(n) && !EXCLUDED_TEMP_NAME.test(n)
}

const OWNED_BRANDS = new Set(['ic', 'wishrun', 'infinite-code'])
const WORKTREE_CARD_RE = /^proj-[a-z0-9]+-(\d+)-[a-z0-9]{4,}$/i
const BRANCH_CARD_RE = /^infinite-code\/[a-z0-9_-]+-(\d+)$/i

function sanitizeSegment(raw, maxLen = 24) {
  return String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, maxLen)
    .replace(/[-_]+$/g, '')
}

/** Parse a positive card number from an integer, numeric string, '#N', or 'kN' (null when none). */
export function parseCardNumber(value) {
  if (typeof value === 'number') return Number.isInteger(value) && value > 0 ? value : null
  const m = String(value ?? '').trim().match(/^(?:#|k)?([1-9]\d*)$/i)
  return m ? Number(m[1]) : null
}

/** Infer card number from a WishRun worktree path (`proj-<id>-<N>-<shortId>`) or branch name, else null. */
export function inferCardNumberFromPath(cwd = '', branch = '') {
  const base = cwd ? basename(String(cwd)) : ''
  const fromDir = base.match(WORKTREE_CARD_RE)
  if (fromDir) return parseCardNumber(fromDir[1])
  const fromBranch = String(branch || '').trim().match(BRANCH_CARD_RE)
  if (fromBranch) return parseCardNumber(fromBranch[1])
  return null
}

/**
 * #233: Build a safe, owned mkdtemp prefix carrying the card tag (`k<N>` or sanitized `todoId`) when known,
 * guaranteed to produce a name matching OWNED_TEMP_NAME and never matching EXCLUDED_TEMP_NAME.
 * Examples: `ic-k233-gate-`, `ic-td-00000000-gate-`, `ic-k233-test-`, `ic-gate-`.
 */
export function buildCardTempPrefix({ todoNumber = null, todoId = '', role = 'gate', brand = 'ic' } = {}) {
  const b = OWNED_BRANDS.has(brand) ? brand : 'ic'
  const r = sanitizeSegment(role, 16) || 'gate'
  const num = parseCardNumber(todoNumber)
  const tag = num ? `k${num}` : sanitizeSegment(todoId, 24)
  let prefix = tag ? `${b}-${tag}-${r}-` : `${b}-${r}-`
  if (EXCLUDED_TEMP_NAME.test(prefix) || prefix === 'ic-gate-node-') {
    prefix = tag ? `${b}-card-${tag}-${r}-` : `${b}-run-${r}-`
  }
  if (!OWNED_TEMP_NAME.test(`${prefix}AbC123`) || EXCLUDED_TEMP_NAME.test(prefix)) {
    prefix = `${b}-gate-`
  }
  return prefix
}

/** realpath of the nearest existing ancestor + the missing tail (/var vs /private/var compare equal after deletion). */
export function canonicalPath(p) {
  const raw = String(p || '')
  if (!raw) return ''
  let cur = resolve(raw)
  const tail = []
  for (;;) {
    try {
      return tail.length ? join(realpathSync(cur), ...tail.reverse()) : realpathSync(cur)
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return resolve(raw)
      tail.push(basename(cur))
      cur = parent
    }
  }
}

const entryName = real => `${createHash('sha256').update(real).digest('hex').slice(0, 24)}.json`
/** The registry file name of a (real) path. */
export const tempEntryName = entryName
const UID_NUM = typeof process.getuid === 'function' ? process.getuid() : null

export const MAX_TEMP_HOLDERS = 16
const validPid = n => Number.isInteger(n) && n > 0

/** Whether POSIX process group `pgid` still has a member (EPERM: it exists but is not ours → alive). Never on Windows. */
export function processGroupAlive(pgid) {
  const n = Number(pgid)
  if (process.platform === 'win32' || !validPid(n)) return false
  try {
    process.kill(-n, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

/** The holders of an entry: `holders`, or — older format — its single `pid`. */
export function entryHolders(entry) {
  if (Array.isArray(entry?.holders)) return entry.holders
  return validPid(Number(entry?.pid)) ? [{ pid: Number(entry.pid), group: false }] : []
}

/** A holder is alive while its pid runs or, for a group holder, while any process of its group runs. */
export function holderAlive(h, { isAlive = isProcessAlive, isGroupAlive = processGroupAlive } = {}) {
  return Boolean(isAlive(h.pid) || (h.group && isGroupAlive(h.pid)))
}

const holdersValid = hs => Array.isArray(hs) && hs.length > 0 && hs.length <= MAX_TEMP_HOLDERS
  && hs.every(h => h && typeof h === 'object' && validPid(h.pid) && typeof h.group === 'boolean')

/**
 * '' when a record's liveness fields can be trusted, else the reason: createdAt must be a finite positive number
 * ('bad-created-at': a missing time must not read as "registered long ago"), and the record must name at least one
 * holder — well-formed `holders`, or (older format) a positive integer `pid` ('bad-holders': no holder must not read
 * as "nothing uses it"). One check for the reader and for registration's merge.
 */
export function livenessProblem(e) {
  if (!(typeof e?.createdAt === 'number' && Number.isFinite(e.createdAt) && e.createdAt > 0)) return 'bad-created-at'
  if (e.holders !== undefined) return holdersValid(e.holders) ? '' : 'bad-holders'
  return validPid(e.pid) ? '' : 'bad-holders'
}

// Union by (pid, group). Over the cap only dead holders are dropped; if the live ones alone exceed it the entry fails
// validation, which keeps its target (the sweeper reports it and leaves it alone).
function mergeHolders(prev, add) {
  const out = []
  for (const h of [...prev, ...add]) if (!out.some(o => o.pid === h.pid && o.group === h.group)) out.push({ pid: h.pid, group: h.group })
  return out.length <= MAX_TEMP_HOLDERS ? out : out.filter(h => holderAlive(h))
}

// The current entry of `real` in this registry when it is ours (regular file, our owner and format, same path and
// kind), else null — a foreign or broken file is replaced, never merged.
function ownEntry(file, real, kind) {
  try {
    if (!lstatSync(file).isFile()) return null
    const e = JSON.parse(readFileSync(file, 'utf8'))
    if (e?.v !== 1 || e.owner !== TEMP_OWNER || e.path !== real || e.kind !== kind) return null
    return livenessProblem(e) ? null : e
  } catch {
    return null
  }
}

/**
 * The registry directory of `realRoot`, checked: '' + reason unless it is a real directory (not a symlink) owned by
 * this user whose real path is exactly <realRoot>/<registry dir name>. Every read, write and removal goes through
 * this check, so a registry dir planted as a link to somewhere else is never read from, written to or cleaned.
 */
export function checkRegistryDir(realRoot) {
  const dir = join(realRoot, TEMP_REGISTRY_DIRNAME)
  let st
  try { st = lstatSync(dir) } catch (err) { return { dir, state: err?.code === 'ENOENT' ? 'absent' : 'unreadable', reason: err?.code || 'stat-failed' } }
  if (st.isSymbolicLink()) return { dir, state: 'unsafe', reason: 'registry-symlink' }
  if (!st.isDirectory()) return { dir, state: 'unsafe', reason: 'registry-not-directory' }
  if (UID_NUM !== null && st.uid !== UID_NUM) return { dir, state: 'unsafe', reason: 'registry-foreign-uid' }
  let real
  try { real = realpathSync(dir) } catch (err) { return { dir, state: 'unreadable', reason: err?.code || 'realpath-failed' } }
  if (real !== dir) return { dir, state: 'unsafe', reason: 'registry-realpath-mismatch' }
  return { dir, state: 'ok', reason: '' }
}

// A registry entry file may only be unlinked when it is a regular file (not a link) directly in a checked registry dir.
function unlinkEntry(file) {
  const dir = dirname(file)
  if (checkRegistryDir(dirname(dir)).state !== 'ok') return false
  try {
    const st = lstatSync(file)
    if (!st.isFile()) return false
    unlinkSync(file)
    return true
  } catch {
    return false
  }
}

// Registered by this process: unregister whatever its own cleanup has already deleted (at exit / releaseGoneTemps).
const mine = new Map() // real path -> registry file
let exitHooked = false
/** Unregister every path this process registered that no longer exists. Returns how many entries were dropped. */
export function releaseGoneTemps() {
  let n = 0
  for (const [real, file] of mine) {
    if (existsSync(real)) continue
    mine.delete(real)
    if (unlinkEntry(file)) n += 1
  }
  return n
}

/**
 * Register `path` (must exist) as an owned temp root. Returns { file, path } or null; never throws.
 * Holders: `holders` ([{ pid, group }]) or the single `pid` (+ `group`); they are added to the holders of an existing
 * entry for the same path, whose createdAt / worktree / todoId are kept. `worktree` is the repository/worktree the
 * producer runs in (canonicalised), `todoId` the card when known.
 */
export function registerTemp({ path, kind, pid = process.pid, group = false, holders, worktree = '', todoId = '', now = Date.now() } = {}) {
  try {
    if (!TEMP_REGISTRY_KINDS.includes(kind) || !path) return null
    const real = realpathSync(resolve(String(path)))
    const parent = dirname(real)
    // Not recursive: the parent exists (real does), and a removed root must never be resurrected.
    try { mkdirSync(join(parent, TEMP_REGISTRY_DIRNAME), { mode: 0o700 }) } catch (err) { if (err?.code !== 'EEXIST') throw err }
    const { dir, state } = checkRegistryDir(parent)
    if (state !== 'ok') return null
    const file = join(dir, entryName(real))
    const add = (Array.isArray(holders) ? holders : [{ pid, group }])
      .map(h => ({ pid: Number(h?.pid), group: h?.group === true })).filter(h => validPid(h.pid))
    if (!add.length) return null
    const prev = ownEntry(file, real, kind)
    const merged = mergeHolders(prev ? entryHolders(prev) : [], add)
    const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
    const entry = {
      v: 1, owner: TEMP_OWNER, kind, path: real, pid: merged[0]?.pid || 0, holders: merged,
      createdAt: Number(prev?.createdAt) || Number(now) || Date.now(),
      worktree: prev?.worktree || (worktree ? canonicalPath(worktree) : ''), todoId: prev?.todoId || String(todoId || ''),
    }
    // 'wx': never write through something already sitting at the temp name; rename replaces, it does not follow.
    writeFileSync(tmp, JSON.stringify(entry) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
    mine.set(real, file)
    if (!exitHooked) {
      exitHooked = true
      process.once('exit', releaseGoneTemps)
    }
    return { file, path: real }
  } catch {
    return null
  }
}

/**
 * mkdtemp under `base` (default os.tmpdir()) + registerTemp in one step, for scripts and CLI tools: kind
 * script-temp, this process as holder, `worktree` = the repository the script runs from. The prefix must be an owned
 * one (`ic-` / `infinite-code-` / `wishrun-`). A dir the script removes is unregistered at exit; one it keeps on
 * purpose (--keep) must be released with unregisterTemp(path): it is then only reported, instead of being reclaimed
 * shortly after the script is gone. Returns the mkdtemp path.
 */
export function makeRegisteredTemp(prefix, { base = tmpdir(), worktree = '', todoId = '', kind = 'script-temp' } = {}) {
  const p = String(prefix)
  if (!OWNED_TEMP_NAME.test(`${p}AbC123`) || EXCLUDED_TEMP_NAME.test(p)) {
    throw new TypeError(`makeRegisteredTemp: prefix ${JSON.stringify(p)} does not give an owned temp name`)
  }
  const path = mkdtempSync(join(base, p))
  registerTemp({ path, kind, worktree, todoId })
  return path
}

/** Drop the registry entry of `path` (which may already be deleted). Never throws; true when an entry was removed. */
export function unregisterTemp(path) {
  try {
    const real = canonicalPath(path)
    if (!real) return false
    mine.delete(real)
    return unlinkEntry(join(dirname(real), TEMP_REGISTRY_DIRNAME, entryName(real)))
  } catch {
    return false
  }
}

/**
 * The registry that lives directly in `root`: { dir, state, reason, entries: [{ file, entry, valid, reason, claim }] }.
 * state: 'absent' (none yet), 'ok', or — fail-closed for the caller — 'unsafe' / 'unreadable' (entries then empty).
 * An entry is valid only if it is a regular file that parses, carries this owner / schema / a known kind, its path
 * is an absolute direct child of `root` with a matching file name, and its liveness fields pass livenessProblem()
 * (createdAt, holders / older-format pid). Anything else is reported; `claim` carries the
 * real path (canonicalPath) of the target a record names (if any), so the caller can report that target as
 * unconfirmed-claim whichever alias the record used.
 */
export function inspectTempRegistry(root) {
  let realRoot
  try { realRoot = realpathSync(String(root)) } catch { return { dir: '', state: 'absent', reason: 'no-root', entries: [] } }
  const check = checkRegistryDir(realRoot)
  if (check.state !== 'ok') return { ...check, entries: [] }
  let names = []
  try { names = readdirSync(check.dir) } catch (err) { return { ...check, state: 'unreadable', reason: err?.code || 'readdir-failed', entries: [] } }
  const entries = []
  for (const name of names.sort()) {
    const file = join(check.dir, name)
    let st = null
    try { st = lstatSync(file) } catch {}
    let entry = null
    if (st?.isFile()) { try { entry = JSON.parse(readFileSync(file, 'utf8')) } catch {} }
    const raw = entry && typeof entry.path === 'string' && isAbsolute(entry.path) ? resolve(entry.path) : ''
    // The target a record names, on the same real-path footing as the sweep's own listing (realpath'd root + name):
    // a claim made through a symlinked alias or /var vs /private/var still matches the dir it points at.
    const claim = raw ? canonicalPath(raw) : ''
    const reason = !st?.isFile() ? 'not-a-file'
      : !name.endsWith('.json') ? (name.endsWith('.tmp') ? 'partial-entry' : 'not-an-entry')
        : !entry || typeof entry !== 'object' ? 'unreadable'
          : entry.v !== 1 || entry.owner !== TEMP_OWNER ? 'foreign-owner'
            : !TEMP_REGISTRY_KINDS.includes(entry.kind) ? 'unknown-kind'
              : !raw || raw !== entry.path ? 'bad-path'
                : dirname(entry.path) !== realRoot ? 'outside-root'
                  : name !== entryName(entry.path) ? 'name-mismatch'
                    : livenessProblem(entry)
    entries.push({ file, entry, valid: !reason, reason, claim })
  }
  return { ...check, entries }
}

/** Entries of the registry in `root` (see inspectTempRegistry); [] when there is none or it is unsafe. */
export function readTempRegistry(root) {
  return inspectTempRegistry(root).entries
}

/** The Chromium process-singleton directory of a profile (`<userDataDir>/SingletonSocket` → its target dir), or ''. */
export function findChromeSingletonDir(userDataDir) {
  try {
    const link = readlinkSync(join(String(userDataDir), 'SingletonSocket'))
    const dir = dirname(resolve(String(userDataDir), link))
    if (!CHROME_SINGLETON_NAME.test(basename(dir))) return ''
    return realpathSync(dir)
  } catch {
    return ''
  }
}

let darwinTemp
function darwinUserTempDir() {
  if (darwinTemp !== undefined) return darwinTemp
  darwinTemp = ''
  try {
    const r = spawnSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8', timeout: 2000 })
    if (r.status === 0) darwinTemp = String(r.stdout || '').trim()
  } catch {}
  return darwinTemp
}

/**
 * The per-user system temp roots this process' children write to: os.tmpdir() and, on macOS, the
 * DARWIN_USER_TEMP_DIR Chromium uses regardless of $TMPDIR. Real paths, deduplicated, existing only.
 */
export function systemTempRoots({ platform = process.platform } = {}) {
  const out = []
  const add = p => {
    if (!p) return
    try {
      const r = realpathSync(p)
      if (!out.includes(r)) out.push(r)
    } catch {}
  }
  add(tmpdir())
  if (platform === 'darwin') add(darwinUserTempDir())
  return out
}

export { isProcessAlive }
