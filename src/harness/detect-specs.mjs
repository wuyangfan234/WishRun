// Declarative native CLI detection and credential change tracking.
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep, win32 } from 'node:path'
import { findExecutable, pathDirs } from './cli-process.mjs'
import { modelEfforts } from '../shared/reasoning-effort.mjs'

function isRegularFile(p) {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

// Hermes rewrites updated_at on save and increments request_count even for an
// otherwise unchanged credential pool. Keep account and credential changes.
const VOLATILE_AUTH_FIELDS = new Set([
  'updated_at', 'last_refresh', 'last_used_at', 'last_status_at', 'request_count',
  'last_error_reset_at', 'status_cleared_at', 'expires_at', 'expires_at_ms', 'obtained_at',
])

// Project the same picker fields for catalog reads and change detection. Cache
// refresh times, instructions, and per-endpoint credential hashes are irrelevant.
export function codexModelFields(entry) {
  if (typeof entry === 'string') entry = { id: entry }
  if (!entry || typeof entry !== 'object') return null
  if (entry.hidden === true || String(entry.visibility || '').toLowerCase() === 'hide') return null
  const id = String(entry.model || entry.id || entry.slug || '').trim()
  if (!id) return null
  return {
    id,
    name: entry.displayName || entry.display_name || entry.name || id,
    description: entry.description || '',
    reasoningEfforts: modelEfforts(entry),
    defaultReasoningEffort: entry.defaultReasoningEffort || entry.default_reasoning_level,
    contextWindow: entry.contextWindow || entry.context_window,
    isDefault: Boolean(entry.isDefault),
  }
}

export function hermesModelId(model) {
  return typeof model === 'string' && /^\w[\w./:@+\[\]-]*$/.test(model) && !model.includes('://')
}

const ORDINARY_ROW = /^(?:custom:)?[\w.-]+$/i

export function hermesProviderRows(cache) {
  // Custom endpoint cache keys can contain a URL and credential fingerprint.
  return Object.keys(cache).sort()
    .filter(k => ORDINARY_ROW.test(k) && Array.isArray(cache[k]?.models))
    .map(k => [k, cache[k].models.filter(hermesModelId)])
}

// #131 Every ordinary (provider slug) row exactly as stored, for the installed Hermes to judge. Never
// listed directly: a row counts only with the credential identity and age Hermes itself would accept.
function ordinaryRows(cache) {
  return Object.fromEntries(Object.keys(cache).sort().filter(k => ORDINARY_ROW.test(k)).map(k => [k, cache[k]]))
}

const NAMED_ROW = /^custom:(https?:\/\/[^#]+)#.+$/i

// #131 Named endpoint rows change when Hermes refreshes them. Hash their IDs, owner and kind, never the
// write time Hermes stamps on every refresh. The digest is the only thing that leaves this snapshot.
function namedRowsDigestInput(cache) {
  return Object.keys(cache).sort().filter(k => NAMED_ROW.test(k) && Array.isArray(cache[k]?.models))
    .map(k => [k, cache[k].fp ?? null, cache[k].native_catalog === true, cache[k].models])
}

// #131 Hermes keys a named endpoint row by its URL and the fingerprint of the credentials, API mode and
// headers in use (hermes_cli/models.py cached_fetch_api_models). Only the row of that exact identity
// is the endpoint's cache, and only in the shape Hermes accepts (_cache_entry_valid): matching fp,
// numeric write time, and models, which may be empty only in a native catalog.
function customRowLookup(cache) {
  return (url, fp) => {
    if (!fp || !url) return null
    const row = cache[`custom:${url.toLowerCase()}#${fp}`]
    if (!row || typeof row !== 'object' || row.fp !== fp || !Array.isArray(row.models)) return null
    if (typeof row.at !== 'number' || !Number.isFinite(row.at)) return null
    const native = row.native_catalog === true
    if (!row.models.length && !native) return null
    return { at: row.at, native, models: row.models.filter(id => hermesModelId(id) && !id.includes(fp)) }
  }
}

function fingerprintContent(name, bytes) {
  if (name === 'config.yaml') return { content: bytes, configBytes: bytes }
  if (!name.endsWith('.json')) return { content: bytes }
  try {
    const value = JSON.parse(bytes)
    if (name === 'models_cache.json') {
      const models = value.models ?? value.data
      if (Array.isArray(models)) return { content: JSON.stringify(models.map(codexModelFields).filter(Boolean)) }
    }
    if (name === 'provider_models_cache.json') {
      const hermesRows = hermesProviderRows(value)
      const named = namedRowsDigestInput(value)
      const content = JSON.stringify(named.length ? [hermesRows, named] : hermesRows)
      // A plain object is the only shape Hermes reads rows from.
      const rows = value && typeof value === 'object' && !Array.isArray(value) ? ordinaryRows(value) : {}
      return { content, hermesRows, selectCustom: customRowLookup(value), readRows: () => rows }
    }
    const content = JSON.stringify(value, (key, v) => {
      if (VOLATILE_AUTH_FIELDS.has(key)) return undefined
      if (!v || typeof v !== 'object' || Array.isArray(v)) return v
      return Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
    })
    return { content }
  } catch {
    // A partial rewrite can be invalid JSON. Never log parser errors (they quote input).
    return { content: bytes }
  }
}

// Check and read the same open file even when a CLI replaces the path mid-sample.
const MAX_DISCOVERY_BYTES = 8 * 1024 * 1024

function discoverySnapshot(p) {
  const fd = openSync(p, constants.O_RDONLY | (constants.O_NONBLOCK || 0))
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return {}
    if (st.size > MAX_DISCOVERY_BYTES) return { oversize: st.size }
    const bytes = Buffer.alloc(st.size)
    let offset = 0
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!n) return {}
      offset += n
    }
    // Discard partial contents if the writer grew or truncated this inode.
    const size = fstatSync(fd).size
    if (size > MAX_DISCOVERY_BYTES) return { oversize: size }
    return size === bytes.length ? { bytes } : {}
  } finally {
    closeSync(fd)
  }
}

export function readDiscoveryFile(p) {
  return discoverySnapshot(p).bytes ?? null
}

function fileObservation(p, contentFingerprint) {
  try {
    if (contentFingerprint) {
      const { bytes, oversize } = discoverySnapshot(p)
      if (oversize) return { stamp: `oversize:${oversize}` }
      if (!bytes) return { stamp: '' }
      const { content, ...sample } = fingerprintContent(basename(p), bytes)
      return { stamp: createHash('sha256').update(content).digest('hex'), ...sample }
    }
    // Other specs include opaque files such as opencode.db. Keep those metadata-only.
    const st = statSync(p)
    return { stamp: st.isFile() ? `${Math.floor(st.mtimeMs)}:${st.size}` : '' }
  } catch {
    return { stamp: '' }
  }
}

function sameDirectory(a, b) {
  return a.isDirectory() && b.isDirectory() && a.ino > 0n && a.dev === b.dev && a.ino === b.ino
}

function deletionMarkerAbsent(profiles, name) {
  const deleted = join(profiles, '.deleted')
  try {
    if (!lstatSync(deleted).isDirectory()) return false
    lstatSync(join(deleted, name))
    return false
  } catch (err) {
    return err?.code === 'ENOENT'
  }
}

function profileDirectory(profiles, name, spelling = name) {
  const profile = lstatSync(join(profiles, name), { bigint: true })
  if (!profile.isDirectory()) return null
  if (spelling !== name && !sameDirectory(profile, lstatSync(join(profiles, spelling), { bigint: true }))) return null
  return deletionMarkerAbsent(profiles, name) ? profile : null
}

// A profiles container can be reached by an alias inside or outside its root.
function profileRoot(parent, realParent) {
  for (const root of new Set([realpathSync.native(dirname(parent)), dirname(realParent)])) {
    const profiles = statSync(join(root, 'profiles'), { bigint: true, throwIfNoEntry: false })
    if (profiles && sameDirectory(statSync(parent, { bigint: true }), profiles)) return root
  }
}

// Walk from the root down. Resolving the entire parent first would erase the
// owner of a link such as profiles/team/extra -> outside.
function validHermesAncestors(owner, checked) {
  const container = dirname(owner)
  if (owner === container || checked.has(owner)) return true
  if (!validHermesAncestors(container, checked)) return false
  checked.add(owner)
  const realContainer = realpathSync.native(container)
  const root = profileRoot(container, realContainer)
  if (root) {
    const profiles = join(root, 'profiles')
    const spelling = basename(owner)
    if (!lstatSync(profiles).isDirectory()) return false
    if (!profileDirectory(profiles, spelling.toLowerCase(), spelling)) return false
  }
  const real = realpathSync.native(owner)
  if (real === owner) return true
  if (lstatSync(owner).isSymbolicLink() && !validHermesAncestors(resolve(realContainer, readlinkSync(owner)), checked)) return false
  return validHermesAncestors(real, checked)
}

// Identify a profiles directory before following the last component. A link
// under profiles must never turn an escaping profile into an ordinary home.
function hermesLocation(base) {
  const seen = new Set()
  const checked = new Set()
  while (!seen.has(base)) {
    seen.add(base)
    const parent = dirname(base)
    if (!validHermesAncestors(parent, checked)) return null
    const realParent = realpathSync.native(parent)
    const actual = statSync(parent, { bigint: true })
    if (!sameDirectory(actual, lstatSync(realParent, { bigint: true }))) return null

    const owner = profileRoot(parent, realParent)
    if (owner) return { root: owner, pinned: basename(base) }
    const last = lstatSync(base, { bigint: true })
    if (last.isSymbolicLink()) {
      // A home alias may itself point into profiles. Classify every hop.
      const next = resolve(realParent, readlinkSync(base))
      if (!sameDirectory(statSync(base, { bigint: true }), statSync(next, { bigint: true }))) return null
      base = next
      continue
    }
    const root = realpathSync.native(base)
    return sameDirectory(last, statSync(root, { bigint: true })) ? { root } : null
  }
  return null
}

// #133 The Hermes root used when HERMES_HOME is unset. Hermes treats spaces in the non-Windows data directory
// suffix literally; on Windows the root lives under (redirectable) LOCALAPPDATA.
export function hermesDefaultRoot({ env = process.env, home = homedir(), platform = process.platform } = {}) {
  if (platform !== 'win32') return home + '/.hermes' + (env.HERMES_DATA_DIR_SUFFIX ?? '')
  const local = env.LOCALAPPDATA?.trim() || win32.join(home, 'AppData', 'Local')
  return win32.join(local, `hermes${env.HERMES_DATA_DIR_SUFFIX?.trim() || ''}`)
}

function hermesBase({ env, home, platform, cwd }) {
  let path = env.HERMES_HOME?.trim()
  if (!path) {
    path = hermesDefaultRoot({ env, home, platform })
  } else {
    // Hermes expands variables once, then the home prefix. Avoid join/resolve
    // until we can check whether folding a link followed by .. changes its target.
    path = path.replace(/\$(?:\{([^}]+)\}|(\w+))/g, (token, braced, plain) => {
      const name = braced || plain
      return Object.hasOwn(env, name) ? env[name] : name === 'HOME' ? home : token
    })
    if (path === '~' || path.startsWith('~/') || (platform === 'win32' && path.startsWith('~\\'))) {
      const userHome = platform === 'win32' ? env.USERPROFILE : env.HOME
      path = (userHome || home) + path.slice(1)
    }
  }
  if (!path || (!isAbsolute(path) && !isAbsolute(cwd))) return null
  const raw = isAbsolute(path) ? path : cwd + sep + path
  const base = resolve(raw)
  if (raw.split(platform === 'win32' ? /[\\/]/ : '/').includes('..')) {
    if (realpathSync.native(raw) !== realpathSync.native(base)
      || !sameDirectory(statSync(raw, { bigint: true }), statSync(base, { bigint: true }))) return null
  }
  return base
}

export function hermesProfileId(base) {
  return base ? createHash('sha256').update(base).digest('hex') : ''
}

// Mirror the Hermes CLI's profile selection without running it or changing the
// process environment. An explicit profile directory pins the selection, but
// HERMES_HOME pointing at a root still follows that root's active_profile.
export function resolveHermesDiscoveryHome(opts) {
  return resolveHermesProfile(opts)?.home ?? null
}

// #133 The one Hermes profile resolver. Model discovery, quota/credential reads, the orchestrator and its error
// hints all take the selected home from here: { home, name } ('default' for the root), or null when the
// selection is invalid, stale or escapes its root. null means unknown: callers never fall back to another
// profile or the root.
export function resolveHermesProfile({ env = process.env, home = homedir(), platform = process.platform, cwd = tmpdir(), args = [] } = {}) {
  let location
  try {
    const base = hermesBase({ env, home, platform, cwd })
    if (!base) return null
    location = hermesLocation(base)
  } catch { return null }
  if (!location) return null
  const { root, pinned } = location
  const atRoot = { home: root, name: 'default' }
  let name
  for (const [i, arg] of args.entries()) {
    if (arg === '--') break
    if (arg === '-p' || arg === '--profile') { name = args[i + 1] || ''; break }
    if (arg.startsWith('--profile=')) { name = arg.slice('--profile='.length); break }
  }
  if (name === undefined && !pinned) {
    try {
      const selector = readDiscoveryFile(join(root, 'active_profile'))
      if (!selector) return null
      name = selector.toString('utf8').trim()
    } catch (err) {
      if (err?.code !== 'ENOENT') return null
    }
    if (!name) return atRoot
  }
  // A pinned path selects a named directory, never an alias for the root.
  const spelling = name === undefined ? pinned : undefined
  if (name === undefined) name = pinned.toLowerCase()
  else {
    name = name.trim().toLowerCase()
    if (name === 'default') return atRoot
  }
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) || ['default', 'hermes', 'test', 'tmp', 'root', 'sudo'].includes(name)) return null

  // A stale, deleted or escaping selector must never expose a different profile.
  const profiles = join(root, 'profiles')
  const selected = join(profiles, name)
  try {
    const parent = lstatSync(profiles, { bigint: true })
    if (!parent.isDirectory()) return null
    const profile = profileDirectory(profiles, name, spelling)
    if (!profile) return null
    const markers = ['config.yaml', '.env', 'SOUL.md', 'profile.yaml', 'auth.json', 'state.db']
    const real = realpathSync.native(selected)
    if (!sameDirectory(profile, statSync(real, { bigint: true }))
      || !sameDirectory(parent, statSync(dirname(real), { bigint: true }))) return null
    return markers.some(file => isRegularFile(join(real, file))) ? { home: real, name } : null
  } catch {
    return null
  }
}

// #141 Strip CLI profile flags (-p / --profile / --profile=...) before `--` so an explicit Agent profile
// cannot be overridden by a manifest's launch args.
export function stripHermesProfileArgs(args = []) {
  const list = Array.isArray(args) ? args : []
  const out = []
  for (let i = 0; i < list.length; i++) {
    const arg = list[i]
    if (arg === '--') {
      out.push(...list.slice(i))
      break
    }
    if (arg === '-p' || arg === '--profile') {
      if (i + 1 < list.length) i++
      continue
    }
    if (typeof arg === 'string' && arg.startsWith('--profile=')) continue
    out.push(arg)
  }
  return out
}

// #141 Launch args for an explicitly selected Hermes profile.
// A named profile (<root>/profiles/<name>) is pinned by HERMES_HOME alone in Hermes v1.0.4 (profile_layout_root
// detects the profiles/<name> layout and skips active_profile), so no extra CLI flag is added.
// Explicit 'default' points HERMES_HOME at <root>, where Hermes v1.0.4 still reads active_profile unless
// `--profile default` is present in argv (same rule as hermes-custom-models.mjs readConfig).
export function hermesProfileLaunchArgs(baseArgs = [], profileName = '') {
  const stripped = stripHermesProfileArgs(baseArgs)
  if (String(profileName || '').trim().toLowerCase() !== 'default') return stripped
  const dashIdx = stripped.indexOf('--')
  if (dashIdx < 0) return [...stripped, '--profile', 'default']
  return [...stripped.slice(0, dashIdx), '--profile', 'default', ...stripped.slice(dashIdx)]
}

// #141 Resolve an Agent-level Hermes profile setting using the single Hermes profile resolver (resolveHermesProfile).
// Empty profile -> inherited default behavior (no HERMES_HOME injection or arg override).
// Non-empty profile -> validated Hermes profile name ('default' or an existing live named profile under <root>/profiles/<name>).
// Never guesses directories and never falls back to default when a requested profile is invalid or missing.
export function resolveHermesAgentProfile(profile, { env = process.env, home, platform = process.platform, cwd = tmpdir() } = {}) {
  const requested = String(profile ?? '').trim()
  if (!requested) return { requested: '', inherited: true, valid: true, home: null, name: '' }
  const effectiveHome = home !== undefined
    ? home
    : (platform === 'win32' ? (env?.USERPROFILE || env?.HOME || homedir()) : (env?.HOME || homedir()))
  const resolved = resolveHermesProfile({ env, home: effectiveHome, platform, cwd, args: ['--profile', requested] })
  if (!resolved) return { requested, inherited: false, valid: false, home: null, name: '' }
  return { requested, inherited: false, valid: true, home: resolved.home, name: resolved.name }
}

function xdgConfig(env, home) {
  return env?.XDG_CONFIG_HOME || join(home, '.config')
}

function xdgData(env, home) {
  return env?.XDG_DATA_HOME || join(home, '.local', 'share')
}

export const DETECT_SPECS = Object.freeze({
  'claude-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_CLAUDE_BIN',
    commands: Object.freeze(['claude']),
    homeDirs: Object.freeze([['.claude', 'local']]),
    desktopCopies: Object.freeze([]),
    discovery: 'claude-init',
    authFiles: ({ home }) => [
      join(home, '.claude', '.credentials.json'),
      join(home, '.claude.json'),
    ],
  }),
  'codex-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_CODEX_BIN',
    commands: Object.freeze(['codex']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([
      '/Applications/Codex.app/Contents/Resources/codex',
    ]),
    discovery: 'codex-app-server',
    contentFingerprint: true,
    authFiles: ({ env, home }) => {
      const base = env?.CODEX_HOME || join(home, '.codex')
      return [join(base, 'auth.json'), join(base, 'models_cache.json')]
    },
  }),
  'hermes-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_HERMES_BIN',
    commands: Object.freeze(['hermes']),
    homeDirs: Object.freeze([['.hermes', 'bin'], ['AppData', 'Local', 'hermes', 'bin']]),
    desktopCopies: Object.freeze([]),
    discovery: 'hermes-local',
    contentFingerprint: true,
    authFiles: opts => {
      const base = opts.hermesHome === undefined ? resolveHermesDiscoveryHome(opts) : opts.hermesHome
      return base ? ['config.yaml', '.env', 'auth.json', 'provider_models_cache.json'].map(file => join(base, file)) : []
    },
  }),
  'kimi-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_KIMI_BIN',
    commands: Object.freeze(['kimi']),
    homeDirs: Object.freeze([['.kimi-code', 'bin']]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-options',
    authFiles: ({ env, home }) => {
      const base = env?.KIMI_CODE_HOME || join(home, '.kimi-code')
      return [join(base, 'config.toml'), join(base, 'credentials')]
    },
  }),
  'grok-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_GROK_BIN',
    commands: Object.freeze(['grok']),
    homeDirs: Object.freeze([['.grok', 'bin']]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-options',
    authFiles: ({ env, home }) => {
      const base = env?.GROK_HOME || join(home, '.grok')
      return [env?.GROK_AUTH_PATH || join(base, 'auth.json'), join(base, 'config.toml')]
    },
  }),
  'pi-rpc': Object.freeze({
    overrideEnv: 'INFINITE_CODE_PI_BIN',
    commands: Object.freeze(['pi']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    // Pi lists its models only to a running session; the first one fills the catalog.
    discovery: 'version-only',
    authFiles: ({ env, home }) => {
      const base = env?.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent')
      return [join(base, 'auth.json'), join(base, 'models.json')]
    },
  }),
  'opencode-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_OPENCODE_BIN',
    commands: Object.freeze(['opencode']),
    homeDirs: Object.freeze([['.opencode', 'bin']]),
    desktopCopies: Object.freeze([]),
    discovery: 'opencode-http',
    authFiles: ({ env, home }) => [
      join(env?.OPENCODE_CONFIG_DIR || join(xdgConfig(env, home), 'opencode'), 'opencode.json'),
      join(xdgData(env, home), 'opencode', 'auth.json'),
      env?.OPENCODE_DB || join(xdgData(env, home), 'opencode', 'opencode.db'),
    ],
  }),
  'auggie-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_AUGGIE_BIN',
    commands: Object.freeze(['auggie']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-options',
    authFiles: ({ home }) => [join(home, '.augment', 'session.json')],
  }),
  'cline-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_CLINE_BIN',
    commands: Object.freeze(['cline']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-options',
    authFiles: ({ env, home }) => [
      env?.CLINE_PROVIDER_SETTINGS_PATH || join(env?.CLINE_DATA_DIR || join(env?.CLINE_DIR || join(home, '.cline'), 'data'), 'settings', 'providers.json'),
    ],
  }),
  'qwen-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_QWEN_BIN',
    commands: Object.freeze(['qwen']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-options',
    authFiles: ({ home }) => [join(home, '.qwen', 'oauth_creds.json')],
  }),
  'dsh-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_DSH_BIN',
    commands: Object.freeze(['dsh']),
    nativeReplacesNpx: true,
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-options',
    contentFingerprint: true,
    authFiles: ({ env, home }) => {
      const base = env?.DSH_HOME || join(home, '.dsh')
      return [
        join(base, '.credentials.yaml'),
        join(base, 'cordis.patch.yml'),
        join(base, 'profiles', 'acp', 'cordis.patch.yml'),
        join(base, 'profiles', 'acp', 'cordis.yml'),
      ]
    },
  }),
  'devin-acp': Object.freeze({
    overrideEnv: 'INFINITE_CODE_DEVIN_BIN',
    commands: Object.freeze(['devin']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-options',
    authFiles: ({ home }) => [join(home, '.devin', 'config.json'), join(home, '.devin', 'auth.json')],
  }),
  'amp-cli': Object.freeze({
    overrideEnv: 'INFINITE_CODE_AMP_BIN',
    commands: Object.freeze(['amp']),
    homeDirs: Object.freeze([['.amp', 'bin']]),
    desktopCopies: Object.freeze([]),
    discovery: 'version-only',
    authFiles: ({ env, home }) => [
      join(xdgData(env, home), 'amp', 'accounts.json'),
      join(xdgConfig(env, home), 'amp', 'accounts.json'),
    ],
  }),
  'antigravity-cli': Object.freeze({
    overrideEnv: 'INFINITE_CODE_ANTIGRAVITY_BIN',
    commands: Object.freeze(['agy']),
    homeDirs: Object.freeze([['AppData', 'Local', 'agy', 'bin']]),
    desktopCopies: Object.freeze([]),
    discovery: 'acp-options',
    authFiles: ({ home }) => [
      join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      join(home, '.gemini', 'jetski-standalone-oauth-token'),
    ],
  }),
  'cursor-cli': Object.freeze({
    overrideEnv: 'INFINITE_CODE_CURSOR_BIN',
    commands: Object.freeze(['cursor-agent']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'cursor-models',
    authFiles: ({ home }) => [join(home, '.cursor', 'cli-config.json')],
  }),
  'qoder-cli': Object.freeze({
    overrideEnv: 'INFINITE_CODE_QODER_BIN',
    commands: Object.freeze(['qodercli', 'qoderclicn']),
    homeDirs: Object.freeze([]),
    desktopCopies: Object.freeze([]),
    discovery: 'version-only',
    authFiles: ({ env, home }) => [
      join(env?.QODER_CONFIG_DIR || join(home, '.qoder'), 'config.json'),
      join(env?.QODERCN_CONFIG_DIR || join(home, '.qoder-cn'), 'config.json'),
    ],
  }),
  'zcode-cli': Object.freeze({
    overrideEnv: 'INFINITE_CODE_ZCODE_BIN',
    commands: Object.freeze(['zcode']),
    homeDirs: Object.freeze([['.zcode', 'bin'], ['.zcode', 'runtime']]),
    desktopCopies: Object.freeze([]),
    discovery: 'version-only',
    authFiles: ({ env, home }) => {
      const base = env?.ZCODE_DATA_BASE_DIR || home
      return [
        join(base, '.zcode', 'v2', 'credentials.json'),
        env?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || join(base, '.zcode', 'provider_config.json'),
      ]
    },
  }),
})

export function detectSpecFor(manifest) {
  const id = String(manifest?.id || '').trim()
  return (id && DETECT_SPECS[id]) || null
}

function globalBinDirs(home, platform, env) {
  if (platform === 'win32') return [
    join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm'),
    join(home, '.local', 'bin'),
  ]
  return [
    join(home, '.local', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.bun', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]
}

/**
 * Resolve the actual native CLI binary installed on this host for `manifest`.
 * When `explicitPath` is provided (e.g. isolated tests passing `PATH`), extra host directories are skipped
 * so unit tests stay hermetically sealed from the developer's machine.
 */
export function resolveNativeBinary(manifest, {
  env = process.env,
  PATH,
  home = homedir(),
  platform = process.platform,
  includeExtraDirs = PATH === undefined,
  fallbackCommand = '',
} = {}) {
  const spec = detectSpecFor(manifest)
  const dirs = pathDirs(PATH === undefined ? env : { PATH }, platform)

  if (spec?.overrideEnv && env?.[spec.overrideEnv]) {
    const custom = String(env[spec.overrideEnv]).trim()
    const hit = findExecutable(custom, env, platform, { dirs: [''], requireMode: false })
    if (hit) {
      return { found: true, path: hit, command: spec.commands[0] || fallbackCommand, spec }
    }
  }

  if (includeExtraDirs) {
    if (platform === 'win32' && env.LOCALAPPDATA && manifest?.id === 'hermes-acp') {
      dirs.push(join(env.LOCALAPPDATA, 'hermes', 'bin'))
    }
    dirs.push(...(spec?.homeDirs || []).map(parts => join(home, ...parts)), ...globalBinDirs(home, platform, env))
  }
  const explicitLaunch = String(manifest?.launch?.command || '').trim()
  const candidates = explicitLaunch
    ? [explicitLaunch, ...(spec?.commands?.includes(explicitLaunch) ? spec.commands.filter(c => c !== explicitLaunch) : [])]
    : (spec?.commands?.length ? spec.commands : (fallbackCommand ? [fallbackCommand] : []))

  for (const cmd of candidates) {
    if (!isAbsolute(cmd) && /[\\/]/.test(cmd)) continue
    const hit = findExecutable(cmd, env, platform, { dirs, requireMode: false })
    if (hit) return { found: true, path: hit, command: cmd, spec }
  }

  if (includeExtraDirs && platform === 'darwin' && spec?.desktopCopies?.length) {
    for (const desktopBin of spec.desktopCopies) {
      if (isRegularFile(desktopBin)) {
        return { found: true, path: desktopBin, command: spec.commands[0] || fallbackCommand, spec }
      }
    }
  }

  return { found: false, path: null, command: candidates[0] || fallbackCommand, spec }
}

// Use the same native Windows launcher that discovery found, including redirected AppData and CLI
// overrides. Custom launch commands and distribution wrappers (e.g. npx) keep their own arguments.
export function windowsLaunchCommand(manifest, command, env, platform = process.platform) {
  if (platform !== 'win32' || !detectSpecFor(manifest)?.commands.includes(command)) return command
  return resolveNativeBinary(manifest, { env, platform }).path || command
}

// Only the digest and filtered provider/model IDs may leave the observation.
export function authSnapshotFor(manifest, { env = process.env, home = homedir(), platform = process.platform, cwd, hermesHome } = {}) {
  const spec = detectSpecFor(manifest)
  if (!spec?.authFiles) return { fingerprint: '' }
  const files = spec.authFiles({ env, home, platform, cwd, args: manifest.launch?.args, hermesHome }).filter(Boolean)
  const samples = files.map(p => fileObservation(p, spec.contentFingerprint))
  const stamps = samples.map(({ stamp }, i) => `${i}=${stamp}`).join('|')
  // Profiles may have byte-identical files but different runtime catalogs.
  if (spec.discovery === 'hermes-local') {
    const fingerprint = createHash('sha256').update(JSON.stringify([files, stamps])).digest('hex')
    // A missing or unreadable cache is also a completed sample. Never retry by path.
    const cache = samples.find(s => s.hermesRows)
    const config = samples.find(s => s.configBytes)?.configBytes
    const selectCustom = config?.length ? cache?.selectCustom ?? customRowLookup({}) : null
    // Keep the bytes and rows private and tied to this fingerprint, even across async probes. Discovery
    // always reads the configured default, like build_model_state's current-model row.
    const readDefault = config?.length ? () => config : null
    return { fingerprint, hermesRows: cache?.hermesRows ?? [], selectCustom, readDefault, readRows: cache?.readRows ?? (() => ({})) }
  }
  return { fingerprint: stamps }
}

export function authFingerprintFor(manifest, options) {
  return authSnapshotFor(manifest, options).fingerprint
}
