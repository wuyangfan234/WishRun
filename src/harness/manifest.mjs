// harness.json schema check (docs/archive/04-oss-alignment.md §4.2), zero dependencies.
//
// Two layers, on purpose:
//   • this file answers "is this harness.json well-formed?" — every §4.2 field, run by the registry before a
//     manifest is listed;
//   • resolveAcpManifest (./acp/adapter.mjs) answers "can the ACP adapter run on it?" — only the fields it consumes,
//     turned into the settings it runs on.
// A failure throws HARNESS_MANIFEST_INVALID with the harness id and the field path in the message and on the error
// (`err.harnessId`, `err.field`).
//
// Where this deviates from the §4.2 table (documented in docs/archive/04-oss-alignment.md §4.2 and src/adapters/README.md):
//   • `_meta["infinite-code"].envAllowlist` is optional, not required. The adapter enforces it (an allowlist replaces
//     full process.env inheritance), so writing one into hermes-acp would change K4 behaviour; absent = inherit.
//   • `version` must equal the version pinned in `distribution` (npx/uvx). A launch-only harness pins nothing; its
//     `version` records the upstream version the entry was written against and is not compared with detect().
//   • `_meta["infinite-code"].mcp.verifyListed` (K6-1 tool-listing self-check) is accepted as an optional boolean.
//   • `_meta["infinite-code"].timeouts` accepts `initializeMs`, `sessionNewMs`, `loadMs`, `compactMs`, `cancelMs`, `exitGraceMs`,
//     `mcpListedMs`, `reattachRetries` and `reattachRetryMs` (optional positive integers).
//   • unknown keys at the top level and inside `_meta["infinite-code"]` are rejected (private fields live in _meta).
//   • #229: `_meta["infinite-code"].follow` {commands?, companion?} is accepted on ACP manifests (FOLLOW_KEYS below).
//   • #65: `protocol` is `acp` (default when absent) or `stream-json`. A stream-json manifest drops
//     `acpProtocolVersion`/`mode`, carries `streamJson` {dialect, prompt, mcpArgs?, versionArgs?}, accepts only the
//     STREAM_JSON_TIMEOUT_KEYS and must declare the family's real matrix (checkStreamJson).
//   • #358: `protocol` `pi-rpc` (./pi-rpc/adapter.mjs) needs `launch` and an `envAllowlist`, takes PI_RPC_TIMEOUT_KEYS and
//     none of the ACP-only or stream-json-only keys (checkPiRpc).
import { ACP_PROTOCOL_VERSION } from '../acp/client.mjs'
import { compileRedactPatterns } from '../shared/redact.mjs'
import { MCP_TRANSPORTS, PERMISSION_POLICIES } from './acp/adapter.mjs'
import { agentTurnLimits } from './acp/agent-turns.mjs'

export const META_KEY = 'infinite-code'
/**
 * Engine names of the three harnesses the kernel shipped first. Kept for reference and backward compatibility only:
 * since #58 the engine is NOT an enum any more. Any id matching ENGINE_RE is accepted, and a harness is usable as
 * soon as the registry holds a valid manifest for it (engine uniqueness is the registry's job).
 */
export const BUILTIN_HARNESS_ENGINES = Object.freeze(['hermes', 'codex', 'claude-code'])
/** Free engine id (`sessions.create({agent})`, `agents.list[].id`); same shape as a harness id. */
export const ENGINE_RE = /^[a-z][a-z0-9-]*$/
/** 0.x: the kernel has no model proxy, so `scoped` means nothing (docs/archive/04-oss-alignment.md §4.2, G11). */
export const HARNESS_MODES = Object.freeze(['global'])
/**
 * Adapter families. `acp` = JSON-RPC session protocol (src/harness/acp/adapter.mjs); `stream-json` (#65) = one CLI
 * process per prompt printing JSON lines (src/harness/stream-json/adapter.mjs); `pi-rpc` (#358) = Pi's own JSONL command
 * protocol, one process per session (src/harness/pi-rpc/adapter.mjs). A manifest that does not write `protocol` is `acp`
 * (every pre-#65 manifest).
 */
export const HARNESS_PROTOCOLS = Object.freeze(['acp', 'stream-json', 'pi-rpc'])
export const DEFAULT_HARNESS_PROTOCOL = 'acp'
/** Protocol of a (validated or raw) manifest; absent → `acp`. */
export const protocolOfManifest = manifest => {
  const p = manifest?._meta?.['infinite-code']?.protocol
  return p === undefined || p === null ? DEFAULT_HARNESS_PROTOCOL : p
}
export const DISTRIBUTION_KINDS = Object.freeze(['npx', 'uvx', 'binary'])
/** Required booleans (K6-0 measured protocol capabilities). */
export const CAPABILITY_KEYS = Object.freeze(['loadSession', 'resumeSession', 'usage', 'http_mcp'])
/**
 * #58 capability matrix (the three Todos columns). Optional, so a pre-#58 manifest stays valid; values are
 * `true` (usable through this kernel, measured), `false` (not offered or not measured) or `"version"` (depends on the
 * upstream version: offered by some releases, not by the pinned one). An absent key is reported as `null` (undeclared).
 */
export const MATRIX_CAPABILITY_KEYS = Object.freeze(['interject', 'checkpoint', 'compaction'])
export const MATRIX_CAPABILITY_VALUES = Object.freeze([true, false, 'version'])
/** #65: the only checkpoint value a stream-json harness may (and must) declare: continuation = new process + summary. */
export const STREAM_JSON_CHECKPOINT = 'restart'
export const ALL_CAPABILITY_KEYS = Object.freeze([...CAPABILITY_KEYS, ...MATRIX_CAPABILITY_KEYS])
export const TIMEOUT_KEYS = Object.freeze(['initializeMs', 'sessionNewMs', 'loadMs', 'compactMs', 'cancelMs', 'exitGraceMs', 'mcpListedMs', 'reattachRetries', 'reattachRetryMs'])
/**
 * #65 stream-json timeouts (same names = same meaning as ACP where it applies):
 *   initializeMs  — spawn → first JSON event (the CLI's init/handshake line), else killed;
 *   idleMs        — no stdout line for this long inside a turn, else killed (stream-json only);
 *   exitGraceMs   — after the result (or a cancel) the process gets this long to exit, then SIGTERM → SIGKILL;
 *   mcpListedMs   — after the init event, the agent must have fetched tools/list from the injected MCP by then.
 */
export const STREAM_JSON_TIMEOUT_KEYS = Object.freeze(['initializeMs', 'idleMs', 'exitGraceMs', 'mcpListedMs'])
/** #358 pi-rpc timeouts; meanings and defaults: PI_RPC_DEFAULT_TIMEOUTS in ./pi-rpc/adapter.mjs. */
export const PI_RPC_TIMEOUT_KEYS = Object.freeze(['initializeMs', 'commandMs', 'compactMs', 'cancelMs', 'exitGraceMs', 'mcpListedMs', 'idleExitMs'])
/** #65 event dialects the stream-json adapter can parse (src/harness/stream-json/dialects.mjs). */
export const STREAM_JSON_DIALECTS = Object.freeze(['claude', 'codex', 'cursor', 'antigravity', 'zcode'])
export const STREAM_JSON_PROMPT_MODES = Object.freeze(['arg', 'stdin'])
/** Placeholders the stream-json adapter substitutes in launch.args / streamJson.mcpArgs. */
// mcpConfigJson = {"mcpServers":{<name>:{type,url,headers?}}} (Claude Code / Cursor --mcp-config); mcpServersJson = the inner
// map alone (Amp --mcp-config); mcpUrlJson = the first URL as a JSON/TOML string (codex -c mcp_servers.<name>.url=…).
export const STREAM_JSON_PLACEHOLDERS = Object.freeze(['prompt', 'cwd', 'model', 'effort', 'mcpName', 'mcpUrl', 'mcpUrlJson', 'mcpConfigJson', 'mcpServersJson'])
const STREAM_JSON_KEYS = Object.freeze(['dialect', 'prompt', 'mcpArgs', 'versionArgs', 'modelArgs', 'effortArgs'])
const TOP_KEYS = Object.freeze(['id', 'name', 'version', 'description', 'repository', 'license', 'license_url', 'distribution', 'launch', '_meta'])
const META_KEYS = Object.freeze(['engine', 'vendor', 'protocol', 'acpProtocolVersion', 'modes', 'mcp', 'envAllowlist', 'permission', 'mode', 'timeouts', 'capabilities', 'redact', 'setup', 'streamJson', 'follow',
  // ACP read-only lock: applied to read-only sessions only (reviewer sessions, read-only builder / executor sessions).
  'readOnlyMode', 'readOnlyWorkerTools', 'readOnlySessionMeta',
  // #339 ACP only: the engine starts turns by itself (limits in ./acp/agent-turns.mjs).
  'agentTurns'])
/** Placeholders allowed in readOnlySessionMeta strings (substituted per session). */
export const READ_ONLY_META_PLACEHOLDERS = Object.freeze(['cwd', 'tmpdir'])
const READ_ONLY_META_PLACEHOLDER_RE = /\{([^{}]*)\}/g
const MCP_KEYS = Object.freeze(['transport', 'ignoreAdvertisedCapability', 'verifyListed'])
/**
 * #229 `_meta["infinite-code"].follow`: how an ACP harness follows the CLI installed on this host (launch-resolver.mjs).
 *   commands   local command names that run in place of the npx/uvx pin when installed (with the distribution's args);
 *   companion  `{ env, commands }`: an ACP wrapper around another CLI is pointed at the local one through `env`.
 * A launch-only harness already runs the local CLI and declares neither `commands`.
 */
export const FOLLOW_KEYS = Object.freeze(['commands', 'companion'])
export const FOLLOW_COMPANION_KEYS = Object.freeze(['env', 'commands'])
const COMMAND_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/
const isCommandList = v => Array.isArray(v) && v.length > 0 && v.every(x => typeof x === 'string' && COMMAND_NAME_RE.test(x))
/** #58 `_meta["infinite-code"].setup`: copyable commands shown when the harness is not installed / not signed in. */
export const SETUP_KEYS = Object.freeze(['install', 'login', 'note', 'docs'])
const ID_RE = /^[a-z][a-z0-9-]*$/
// X.Y.Z with an optional semver pre-release (`0.2.2-rc.5`: DeepSeek Harness only publishes developer-preview tags).
// Build metadata (`+…`) is still refused: npm pins cannot carry it.
const SEMVER = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?`
const VERSION_RE = new RegExp(`^${SEMVER}$`)
const URL_RE = /^https?:\/\/\S+$/

function invalid(id, field, msg) {
  return Object.assign(new Error(`harness manifest ${id || '?'}: ${field}: ${msg}`), { code: 'HARNESS_MANIFEST_INVALID', harnessId: id || '', field })
}

const isObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const isText = v => typeof v === 'string' && v.trim() !== ''
const isStringList = v => Array.isArray(v) && v.every(x => typeof x === 'string')
const isStringMap = v => isObject(v) && Object.values(v).every(x => typeof x === 'string')

/** Pinned version of an npx (`pkg@X.Y.Z`, `@scope/pkg@X.Y.Z`) or uvx (`pkg@X.Y.Z`, `pkg==X.Y.Z`) package, else null. */
export function pinnedVersion(kind, pkg) {
  const s = String(pkg || '')
  const m = kind === 'uvx'
    ? new RegExp(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[^\]]*\])?(?:@|==)(${SEMVER})$`).exec(s)
    : new RegExp(String.raw`^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*@(${SEMVER})$`).exec(s)
  return m ? m[1] : null
}

function checkKeys(id, obj, allowed, prefix) {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) throw invalid(id, prefix ? `${prefix}.${k}` : k, `unknown field (allowed: ${allowed.join(', ')})`)
}

function checkCommand(id, field, spec) {
  if (!isObject(spec)) throw invalid(id, field, 'must be an object')
  if (!isText(spec.command)) throw invalid(id, `${field}.command`, 'required non-empty string')
  if (spec.args !== undefined && !isStringList(spec.args)) throw invalid(id, `${field}.args`, 'must be string[]')
  if (spec.env !== undefined && !isStringMap(spec.env)) throw invalid(id, `${field}.env`, 'must be an object of strings')
}

function checkDistribution(id, dist, version) {
  if (!isObject(dist) || Object.keys(dist).length === 0) throw invalid(id, 'distribution', `must be an object with one of ${DISTRIBUTION_KINDS.join('|')}`)
  for (const kind of Object.keys(dist)) {
    if (!DISTRIBUTION_KINDS.includes(kind)) throw invalid(id, `distribution.${kind}`, `only ${DISTRIBUTION_KINDS.join('|')} are allowed`)
    const d = dist[kind]
    if (!isObject(d)) throw invalid(id, `distribution.${kind}`, 'must be an object')
    if (kind === 'binary') {
      if (Object.keys(d).length === 0) throw invalid(id, 'distribution.binary', 'needs at least one platform entry')
      for (const [platform, b] of Object.entries(d)) {
        const field = `distribution.binary.${platform}`
        if (!isObject(b)) throw invalid(id, field, 'must be an object')
        if (!isText(b.archive) || !URL_RE.test(b.archive)) throw invalid(id, `${field}.archive`, 'required http(s) URL')
        if (!isText(b.cmd)) throw invalid(id, `${field}.cmd`, 'required non-empty string')
        if (b.args !== undefined && !isStringList(b.args)) throw invalid(id, `${field}.args`, 'must be string[]')
        if (b.env !== undefined && !isStringMap(b.env)) throw invalid(id, `${field}.env`, 'must be an object of strings')
      }
      continue
    }
    const pinned = pinnedVersion(kind, d.package)
    if (!pinned) throw invalid(id, `distribution.${kind}.package`, `must pin an exact version (${kind === 'npx' ? 'name@X.Y.Z' : 'name@X.Y.Z or name==X.Y.Z'}), got ${JSON.stringify(d.package)}`)
    if (pinned !== version) throw invalid(id, `distribution.${kind}.package`, `pinned version ${pinned} differs from version ${version}`)
    if (d.args !== undefined && !isStringList(d.args)) throw invalid(id, `distribution.${kind}.args`, 'must be string[]')
    if (d.env !== undefined && !isStringMap(d.env)) throw invalid(id, `distribution.${kind}.env`, 'must be an object of strings')
  }
}

/** `{{name}}` placeholders in a string; an unknown name is a manifest error. */
const PLACEHOLDER_RE = /\{\{([^{}]*)\}\}/g
function checkPlaceholders(id, field, list) {
  for (const [i, s] of list.entries()) {
    for (const m of s.matchAll(PLACEHOLDER_RE)) {
      if (!STREAM_JSON_PLACEHOLDERS.includes(m[1])) throw invalid(id, `${field}[${i}]`, `unknown placeholder {{${m[1]}}} (allowed: ${STREAM_JSON_PLACEHOLDERS.join(', ')})`)
    }
  }
}

/**
 * #65 stream-json rules. The capability matrix is not free here: this family has no session resume and no way to
 * reach a running turn, so the manifest must say so (interject=false, checkpoint="restart", load/resume=false);
 * http_mcp must match whether the manifest says how to inject the kernel MCP (streamJson.mcpArgs).
 */
function checkStreamJson(id, meta, manifest, p) {
  if (!manifest.launch) throw invalid(id, 'launch', 'a stream-json harness needs launch.command (one process per prompt; distribution-only entries cannot be spawned)')
  const sj = meta.streamJson
  if (!isObject(sj)) throw invalid(id, `${p}.streamJson`, 'required object for protocol "stream-json"')
  checkKeys(id, sj, STREAM_JSON_KEYS, `${p}.streamJson`)
  if (!STREAM_JSON_DIALECTS.includes(sj.dialect)) throw invalid(id, `${p}.streamJson.dialect`, `must be one of ${STREAM_JSON_DIALECTS.join('|')}, got ${JSON.stringify(sj.dialect)}`)
  if (!STREAM_JSON_PROMPT_MODES.includes(sj.prompt)) throw invalid(id, `${p}.streamJson.prompt`, `must be one of ${STREAM_JSON_PROMPT_MODES.join('|')}, got ${JSON.stringify(sj.prompt)}`)
  for (const k of ['mcpArgs', 'versionArgs', 'modelArgs', 'effortArgs']) {
    if (sj[k] !== undefined && !isStringList(sj[k])) throw invalid(id, `${p}.streamJson.${k}`, 'must be string[]')
  }
  const args = manifest.launch.args || []
  checkPlaceholders(id, 'launch.args', args)
  checkPlaceholders(id, `${p}.streamJson.mcpArgs`, sj.mcpArgs || [])
  checkPlaceholders(id, `${p}.streamJson.modelArgs`, sj.modelArgs || [])
  checkPlaceholders(id, `${p}.streamJson.effortArgs`, sj.effortArgs || [])
  const promptSlots = args.filter(a => a.includes('{{prompt}}')).length
  if (sj.prompt === 'arg' && promptSlots !== 1) throw invalid(id, 'launch.args', `streamJson.prompt="arg" needs exactly one {{prompt}} placeholder, found ${promptSlots}`)
  if (sj.prompt === 'stdin' && promptSlots !== 0) throw invalid(id, 'launch.args', 'streamJson.prompt="stdin" must not carry a {{prompt}} placeholder')
  if ((sj.mcpArgs || []).some(a => a.includes('{{prompt}}'))) throw invalid(id, `${p}.streamJson.mcpArgs`, '{{prompt}} belongs in launch.args')
  if (meta.mcp.transport !== 'http') throw invalid(id, `${p}.mcp.transport`, 'stream-json injects the kernel MCP over HTTP only')
  const caps = meta.capabilities
  for (const k of ['loadSession', 'resumeSession']) {
    if (caps[k] !== false) throw invalid(id, `${p}.capabilities.${k}`, 'must be false: stream-json has no session resume (continuation = new process + summary, checkpoint="restart")')
  }
  if (caps.interject !== false) throw invalid(id, `${p}.capabilities.interject`, 'must be false: a running stream-json turn cannot take a message')
  if (caps.checkpoint !== STREAM_JSON_CHECKPOINT) throw invalid(id, `${p}.capabilities.checkpoint`, `must be "${STREAM_JSON_CHECKPOINT}": continuation reopens a new process`)
  if (caps.compaction !== undefined && !MATRIX_CAPABILITY_VALUES.includes(caps.compaction)) throw invalid(id, `${p}.capabilities.compaction`, `must be true, false or "version", got ${JSON.stringify(caps.compaction)}`)
  const injects = Array.isArray(sj.mcpArgs) && sj.mcpArgs.length > 0
  if (caps.http_mcp !== injects) throw invalid(id, `${p}.capabilities.http_mcp`, `must be ${injects}: ${injects ? 'streamJson.mcpArgs injects' : 'without streamJson.mcpArgs the kernel cannot inject'} the per-session MCP`)
}

/**
 * #358 pi-rpc rules. The adapter owns Pi's flags (RPC mode, approval extension, session id), so launch.args may only
 * come before them. The allowlist is required: Pi hands its environment to every shell command it runs.
 */
function checkPiRpc(id, meta, manifest, p) {
  if (!manifest.launch) throw invalid(id, 'launch', 'a pi-rpc harness needs launch.command (one local Pi process per session)')
  if (meta.envAllowlist === undefined) throw invalid(id, `${p}.envAllowlist`, 'required for protocol "pi-rpc"')
  if (meta.mcp.transport !== 'http') throw invalid(id, `${p}.mcp.transport`, 'must be "http": pi-rpc connects the kernel MCP over HTTP only')
  if (meta.capabilities.interject !== false) throw invalid(id, `${p}.capabilities.interject`, 'must be false: the pi-rpc adapter cannot put a message into a running turn')
}

// readOnlySessionMeta is plain JSON; any `{name}` in a string must be a known placeholder.
function checkReadOnlyMeta(id, field, value) {
  if (typeof value === 'string') {
    for (const m of value.matchAll(READ_ONLY_META_PLACEHOLDER_RE)) {
      if (!READ_ONLY_META_PLACEHOLDERS.includes(m[1])) throw invalid(id, field, `unknown placeholder {${m[1]}} (allowed: ${READ_ONLY_META_PLACEHOLDERS.join(', ')})`)
    }
    return
  }
  if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return
  if (Array.isArray(value)) { value.forEach((v, i) => checkReadOnlyMeta(id, `${field}[${i}]`, v)); return }
  if (isObject(value)) { for (const [k, v] of Object.entries(value)) checkReadOnlyMeta(id, `${field}.${k}`, v); return }
  throw invalid(id, field, 'must be JSON (string, number, boolean, null, array or object)')
}

function checkMeta(id, meta, manifest = {}) {
  const p = `_meta.${META_KEY}`
  if (!isObject(meta)) throw invalid(id, p, 'required object')
  checkKeys(id, meta, META_KEYS, p)
  if (typeof meta.engine !== 'string' || !ENGINE_RE.test(meta.engine)) throw invalid(id, `${p}.engine`, `must match ${ENGINE_RE.source} (free engine id; e.g. ${BUILTIN_HARNESS_ENGINES.join('|')}), got ${JSON.stringify(meta.engine)}`)
  if (!isText(meta.vendor)) throw invalid(id, `${p}.vendor`, 'required non-empty string')
  if (meta.protocol !== undefined && !HARNESS_PROTOCOLS.includes(meta.protocol)) throw invalid(id, `${p}.protocol`, `must be one of ${HARNESS_PROTOCOLS.join('|')} (absent = acp), got ${JSON.stringify(meta.protocol)}`)
  const streamJson = meta.protocol === 'stream-json'
  const piRpc = meta.protocol === 'pi-rpc'
  if (streamJson || piRpc) {
    if (meta.acpProtocolVersion !== undefined) throw invalid(id, `${p}.acpProtocolVersion`, `is ACP-only; a ${meta.protocol} harness must not declare it`)
  } else if (meta.acpProtocolVersion !== ACP_PROTOCOL_VERSION) throw invalid(id, `${p}.acpProtocolVersion`, `must be ${ACP_PROTOCOL_VERSION}`)
  if (!Array.isArray(meta.modes) || meta.modes.length === 0 || !meta.modes.every(m => HARNESS_MODES.includes(m))) throw invalid(id, `${p}.modes`, `0.x allows only ${JSON.stringify(HARNESS_MODES)}, got ${JSON.stringify(meta.modes)}`)
  if (!isObject(meta.mcp)) throw invalid(id, `${p}.mcp`, 'required object')
  checkKeys(id, meta.mcp, MCP_KEYS, `${p}.mcp`)
  if (!MCP_TRANSPORTS.includes(meta.mcp.transport)) throw invalid(id, `${p}.mcp.transport`, `must be one of ${MCP_TRANSPORTS.join('|')}, got ${JSON.stringify(meta.mcp.transport)}`)
  for (const k of ['ignoreAdvertisedCapability', 'verifyListed']) {
    if (meta.mcp[k] !== undefined && typeof meta.mcp[k] !== 'boolean') throw invalid(id, `${p}.mcp.${k}`, 'must be boolean')
  }
  if (meta.envAllowlist !== undefined && !(isStringList(meta.envAllowlist) && meta.envAllowlist.every(isText))) throw invalid(id, `${p}.envAllowlist`, 'must be string[] of variable names')
  if (!PERMISSION_POLICIES.includes(meta.permission)) throw invalid(id, `${p}.permission`, `must be one of ${PERMISSION_POLICIES.join('|')}, got ${JSON.stringify(meta.permission)}`)
  if (meta.mode !== undefined && meta.mode !== null && !isText(meta.mode)) throw invalid(id, `${p}.mode`, 'must be a non-empty string or null')
  if (streamJson && meta.mode) throw invalid(id, `${p}.mode`, 'is ACP session/set_mode; a stream-json harness sets its mode in launch.args')
  if (piRpc) {
    for (const k of ['mode', 'readOnlyMode', 'readOnlyWorkerTools', 'readOnlySessionMeta', 'agentTurns', 'follow']) {
      if (meta[k] !== undefined) throw invalid(id, `${p}.${k}`, 'is ACP-only; a pi-rpc harness must not declare it')
    }
  }
  if (!streamJson && meta.streamJson !== undefined) throw invalid(id, `${p}.streamJson`, 'only allowed with protocol "stream-json"')
  // Read-only lock keys: ACP only (they ride on session/new, resume, load and set_mode).
  if (meta.readOnlyMode !== undefined && meta.readOnlyMode !== null && !isText(meta.readOnlyMode)) throw invalid(id, `${p}.readOnlyMode`, 'must be a non-empty string or null')
  if (meta.readOnlyWorkerTools !== undefined && typeof meta.readOnlyWorkerTools !== 'boolean') throw invalid(id, `${p}.readOnlyWorkerTools`, 'must be boolean')
  if (meta.readOnlySessionMeta !== undefined && meta.readOnlySessionMeta !== null) {
    if (!isObject(meta.readOnlySessionMeta)) throw invalid(id, `${p}.readOnlySessionMeta`, 'must be an object or null')
    checkReadOnlyMeta(id, `${p}.readOnlySessionMeta`, meta.readOnlySessionMeta)
  }
  if (streamJson) {
    for (const k of ['readOnlyMode', 'readOnlyWorkerTools', 'readOnlySessionMeta']) {
      if (meta[k] !== undefined) throw invalid(id, `${p}.${k}`, 'is ACP-only; a stream-json harness has no session/new _meta or session/set_mode')
    }
  }
  if (meta.timeouts !== undefined) {
    if (!isObject(meta.timeouts)) throw invalid(id, `${p}.timeouts`, 'must be an object')
    checkKeys(id, meta.timeouts, streamJson ? STREAM_JSON_TIMEOUT_KEYS : piRpc ? PI_RPC_TIMEOUT_KEYS : TIMEOUT_KEYS, `${p}.timeouts`)
    for (const [k, v] of Object.entries(meta.timeouts)) {
      if (!Number.isSafeInteger(v) || v <= 0) {
        throw invalid(id, `${p}.timeouts.${k}`, k === 'reattachRetries' ? 'must be a positive integer' : 'must be a positive integer (ms)')
      }
    }
  }
  if (streamJson && meta.agentTurns !== undefined) throw invalid(id, `${p}.agentTurns`, 'is ACP-only; a stream-json turn ends with its process')
  agentTurnLimits(meta.agentTurns, (field, msg) => { throw invalid(id, `${p}.${field}`, msg) })
  if (!isObject(meta.capabilities)) throw invalid(id, `${p}.capabilities`, 'required object')
  checkKeys(id, meta.capabilities, ALL_CAPABILITY_KEYS, `${p}.capabilities`)
  for (const k of CAPABILITY_KEYS) {
    if (typeof meta.capabilities[k] !== 'boolean') throw invalid(id, `${p}.capabilities.${k}`, `required boolean, got ${JSON.stringify(meta.capabilities[k])}`)
  }
  if (streamJson) {
    checkStreamJson(id, meta, manifest, p)
  } else {
    if (piRpc) checkPiRpc(id, meta, manifest, p)
    for (const k of MATRIX_CAPABILITY_KEYS) {
      const v = meta.capabilities[k]
      if (v !== undefined && !MATRIX_CAPABILITY_VALUES.includes(v)) throw invalid(id, `${p}.capabilities.${k}`, `must be true, false or "version", got ${JSON.stringify(v)}`)
    }
  }
  if (meta.follow !== undefined) {
    const f = meta.follow
    if (streamJson) throw invalid(id, `${p}.follow`, 'is ACP-only: a stream-json harness starts the local CLI for every prompt')
    if (!isObject(f)) throw invalid(id, `${p}.follow`, 'must be an object')
    checkKeys(id, f, FOLLOW_KEYS, `${p}.follow`)
    if (f.commands === undefined && f.companion === undefined) throw invalid(id, `${p}.follow`, `needs one of ${FOLLOW_KEYS.join(', ')}`)
    if (f.commands !== undefined) {
      if (!isCommandList(f.commands)) throw invalid(id, `${p}.follow.commands`, 'must be a non-empty string[] of command names (no path)')
      const pinned = manifest.distribution?.npx || manifest.distribution?.uvx
      if (manifest.launch !== undefined || !pinned) throw invalid(id, `${p}.follow.commands`, 'replaces an npx/uvx pin: needs distribution.npx or distribution.uvx and no launch (a launch harness already runs the local CLI)')
    }
    if (f.companion !== undefined) {
      if (!isObject(f.companion)) throw invalid(id, `${p}.follow.companion`, 'must be an object')
      checkKeys(id, f.companion, FOLLOW_COMPANION_KEYS, `${p}.follow.companion`)
      if (typeof f.companion.env !== 'string' || !ENV_NAME_RE.test(f.companion.env)) throw invalid(id, `${p}.follow.companion.env`, `must be an environment variable name (${ENV_NAME_RE.source})`)
      if (!isCommandList(f.companion.commands)) throw invalid(id, `${p}.follow.companion.commands`, 'must be a non-empty string[] of command names (no path)')
    }
  }
  if (meta.setup !== undefined) {
    if (!isObject(meta.setup)) throw invalid(id, `${p}.setup`, 'must be an object')
    checkKeys(id, meta.setup, SETUP_KEYS, `${p}.setup`)
    for (const [k, v] of Object.entries(meta.setup)) {
      if (!isText(v)) throw invalid(id, `${p}.setup.${k}`, 'must be a non-empty string')
      if (k === 'docs' && !URL_RE.test(v)) throw invalid(id, `${p}.setup.docs`, 'must be an http(s) URL')
    }
  }
  if (meta.redact !== undefined) {
    try {
      compileRedactPatterns(meta.redact, { stringsOnly: true })
    } catch (err) {
      if (err.reason === 'invalid-regex') throw invalid(id, `${p}.redact[${err.index}]`, `not a valid regular expression: ${err.message}`)
      throw invalid(id, `${p}.redact`, 'must be string[] of regular expressions')
    }
  }
}

function deepFreeze(v) {
  if (v && typeof v === 'object') { for (const x of Object.values(v)) deepFreeze(x); Object.freeze(v) }
  return v
}

/**
 * Full §4.2 check. Returns a deep-frozen copy of the manifest; throws HARNESS_MANIFEST_INVALID on the first problem.
 * @param {unknown} manifest parsed harness.json
 * @returns {Readonly<object>}
 */
export function validateHarnessManifest(manifest) {
  if (!isObject(manifest)) throw invalid('', '(root)', 'must be a JSON object')
  const id = typeof manifest.id === 'string' ? manifest.id : ''
  if (!ID_RE.test(id)) throw invalid(id, 'id', `must match ${ID_RE.source}, got ${JSON.stringify(manifest.id)}`)
  checkKeys(id, manifest, TOP_KEYS, '')
  for (const k of ['name', 'version', 'description']) if (!isText(manifest[k])) throw invalid(id, k, 'required non-empty string')
  if (!VERSION_RE.test(manifest.version)) throw invalid(id, 'version', `must be plain X.Y.Z, got ${JSON.stringify(manifest.version)}`)
  if (manifest.repository !== undefined && !(isText(manifest.repository) && URL_RE.test(manifest.repository))) throw invalid(id, 'repository', 'must be an http(s) URL')
  if (manifest.license !== undefined && !isText(manifest.license)) throw invalid(id, 'license', 'must be a non-empty string (SPDX id or "proprietary")')
  if (!isText(manifest.license_url) || !URL_RE.test(manifest.license_url)) throw invalid(id, 'license_url', 'required http(s) URL of the license text')
  if (manifest.distribution === undefined && manifest.launch === undefined) throw invalid(id, 'distribution|launch', 'one of distribution or launch is required')
  if (manifest.distribution !== undefined) checkDistribution(id, manifest.distribution, manifest.version)
  if (manifest.launch !== undefined) checkCommand(id, 'launch', manifest.launch)
  if (!isObject(manifest._meta)) throw invalid(id, '_meta', `required object carrying _meta.${META_KEY}`)
  checkMeta(id, manifest._meta[META_KEY], manifest)
  return deepFreeze(structuredClone(manifest))
}
