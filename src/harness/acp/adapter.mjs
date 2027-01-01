// Generic ACP harness adapter. Everything harness-specific comes from the manifest (harness.json shape,
// docs/archive/04-oss-alignment.md §4.2): launch command/args/env, env allowlist, MCP transport, permission policy,
// timeouts and declared capabilities. A harness that needs more than that (Hermes: its MCP-free engine profile)
// wraps this factory and passes `prepareEnv`; see src/adapters/hermes-acp.mjs.
//
// Fixed in K6-1:
//   G8  session/update mapping covers ACP v1's 19 kinds (./map-update.mjs)
//   G13 agent process exit → session table cleared, client = null, next call respawns; known sessions come back via
//       session/resume or session/load (when the agent advertises it) with mcpServers re-sent; a restore is never
//       evidence that an earlier turn stopped (a Hermes gateway turn in flight is held unconfirmed, holdGatewayStop)
//   G14 session/request_permission answered by a configurable allow/reject policy, logged and emitted as status;
//       the other permission control plane, session/set_mode, is the manifest's `mode` (applied when offered)
// Also: mcpServers are normalised to the ACP McpServer shape before they go out (headers/env as [{name,value}],
// stdio command an absolute path), and when the kernel can see the MCP side (`mcpListed`), a session whose agent
// never fetched tools/list is reopened once in a fresh process, then refused — never run silently without tools.
import { isAbsolute, join } from 'node:path'
import { execCli, findExecutable } from '../cli-process.mjs'
import { mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createAcpClient, ACP_PROTOCOL_VERSION } from '../../acp/client.mjs'
import { parseContextWindow, resolveModelContextWindow } from '../../shared/context-window.mjs'
import { monotonicNowMs } from '../../shared/monotonic-clock.mjs'
import { USAGE_SCOPES } from '../../shared/usage-accounting.mjs'
import { effortFailure, formatEffortLabel, modelEfforts, normalizeEfforts } from '../../shared/reasoning-effort.mjs'
import { SPEED_TIERS, judgeSpeed, normalizeSpeedMode, readSessionSpeed, readSpeedOptions, speedFailure, speedMismatch } from '../../shared/speed-mode.mjs'
import { compileRedactPatterns } from '../../shared/redact.mjs'
import { hermesBinaryId } from '../hermes-version.mjs'
import { parseCliVersion } from '../cli-version.mjs'
import {
  authFingerprintFor, detectSpecFor, hermesProfileId, hermesProfileLaunchArgs,
  resolveHermesAgentProfile, resolveHermesDiscoveryHome, resolveNativeBinary, windowsLaunchCommand,
} from '../detect-specs.mjs'
import { classifyHarnessAvailability, flattenAcpConfigOptions } from '../status.mjs'
import { readDshLocalConfig } from '../dsh-config.mjs'
import {
  acpBaseModels, catalogContainsModel, detectDshCatalogMismatch,
  dshAccountDefault, isRecoverableModelRejection, pickDshFallbackModel, splitAcpVariant,
} from './model-options.mjs'
import { isKnownSessionUpdate, mapSessionUpdate } from './map-update.mjs'
import { releaseSession } from './session-cleanup.mjs'
import { COMMAND_GRACE_MS, createTurnCommands } from './turn-commands.mjs'
import { agentTurnLimits, createAgentTurnWatch, createCompactionWatch, isAgentBusyRejection, isTurnReply } from './agent-turns.mjs'
import { createFollowingAcpAdapter } from './follow.mjs'
// hermes-acp: drop the gateway's duplicated "💭 reasoning block + same reply" tail frame.
import { filterHermesReasoningTail, isHermesAcpManifest, newReasoningTailState } from './hermes-reasoning-tail.mjs'
import {
  AUTO_MODE_CLASSIFIER_MAX_RETRIES,
  AUTO_MODE_CLASSIFIER_RETRY_DELAY_MS,
  buildAutoModeContinuationPrompt,
  classifyTransientAutoModeError,
  createAutoModeClassifierMetrics,
  createAutoModeTurnTracker,
  mergeRetryPromptUsage,
  normalizeAutoModeRetryDelayMs,
  sumAutoModeClassifierMetrics,
} from './auto-mode-classifier.mjs'

export const PERMISSION_POLICIES = Object.freeze(['allow', 'reject'])
export const MCP_TRANSPORTS = Object.freeze(['http', 'stdio'])
// Stage timeout defaults (ms, except reattachRetries):
//   • initializeMs    (60 s): spawn + initialize handshake (unchanged K4 default)
//   • sessionNewMs   (120 s): session/new connects MCP servers before answering (unchanged K4 default)
//   • loadMs         (300 s): session/load & session/resume replay full history as notifications before answering
//   • compactMs      (300 s): /compact or /compress runs a full-context model summarization turn
//   • cancelMs         (3 s): wait for the prompt result after session/cancel
//   • exitGraceMs     (10 s): grace after closing stdin for the agent to flush session writes and exit on its own
//   • mcpListedMs     (10 s): grace for tools/list after session/new returns (claude-agent-acp lists ~28 ms after;
//                             evidence/k6/20261209-probe/claude-acp: frames 12.163Z vs mcp-requests 12.191Z)
//   • reattachRetries / reattachRetryMs: bounded retry loop when reattach hits session_busy
export const DEFAULT_TIMEOUTS = Object.freeze({
  initializeMs: 60000,
  sessionNewMs: 120000,
  loadMs: 300000,
  compactMs: 300000,
  cancelMs: 3000,
  exitGraceMs: 10000,
  mcpListedMs: 10000,
  reattachRetries: 5,
  reattachRetryMs: 1000,
})
const META_KEY = 'infinite-code'
const DISABLED_ACP_MODE_VALUES = new Set(['0', 'false', 'off', 'none', 'null'])

/**
 * Resolves a non-read-only ACP `session/set_mode` override from environment variables.
 * Checks per-harness `INFINITE_CODE_<HARNESS_ID>_MODE` (e.g. `INFINITE_CODE_CLAUDE_ACP_MODE`) before global
 * `INFINITE_CODE_ACP_MODE`. Explicit off values (`0`/`false`/`off`/`none`/`null`) return `null` (disable
 * `session/set_mode` and inherit the engine default); absent/blank returns `undefined` (use manifest `mode`).
 * Read-only sessions are unaffected and always apply `readOnlyMode` (fail-closed).
 */
export function resolveAcpModeOverride(manifestOrId, env = {}) {
  if (!env || typeof env !== 'object') return undefined
  const rawId = typeof manifestOrId === 'string' ? manifestOrId : manifestOrId?.id
  const normalizedId = String(rawId || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  const perHarness = normalizedId ? env[`INFINITE_CODE_${normalizedId}_MODE`] : undefined
  const raw = typeof perHarness === 'string' && perHarness.trim() ? perHarness : env.INFINITE_CODE_ACP_MODE
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  if (!value) return undefined
  if (DISABLED_ACP_MODE_VALUES.has(value.toLowerCase())) return null
  return value
}
// #417 Engines whose idle sessions are closed: what session/close ends there, session/resume or session/load brings back
// under the same id. claude-agent-acp runs each session in a process of its own, so closing one frees about 200 MB.
const SESSION_CLOSE_ENGINES = new Set(['claude-acp'])
// The stopReason values of the ACP session/prompt response (protocol schema).
const ACP_STOP_REASONS = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'])
// Hermes slash commands its `hermes acp` process answers through `session.mutate`, admitting no gateway turn.
const HERMES_LOCAL_COMMAND = /^\/(?:model|compress)(?:\s|$)/

const manifestError = (id, msg) => Object.assign(new Error(`harness manifest ${id || '?'}: ${msg}`), { code: 'HARNESS_MANIFEST_INVALID' })

function readOnlyLockFailed(id, reason) {
  return Object.assign(new Error(`${id}: ${reason}，已拒绝打开会话（只读锁 fail-closed）`), { code: 'HARNESS_READ_ONLY_LOCK_FAILED' })
}

/**
 * Manifest (harness.json) → the settings this adapter runs on. Only the fields the adapter consumes are checked
 * here; the full schema check is the registry's job (K6-2).
 */
export function resolveAcpManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') throw manifestError('', 'must be an object')
  const id = String(manifest.id || '')
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw manifestError(id, 'id must match ^[a-z][a-z0-9-]*$')
  let launch = manifest.launch
  // The daemon's PATH can be shorter than the interactive shell's. Use the binary discovery checked.
  if (id !== 'hermes-acp' && launch?.command && detectSpecFor(manifest)?.commands.includes(launch.command)) {
    const native = resolveNativeBinary(manifest)
    if (native.found) launch = { ...launch, command: native.path }
  }
  if (!launch && manifest.distribution) {
    if (manifest.distribution.npx?.package) {
      const d = manifest.distribution.npx
      const spec = detectSpecFor(manifest)
      const native = spec?.nativeReplacesNpx ? resolveNativeBinary(manifest) : null
      if (native?.found && native.path) {
        launch = { command: native.path, args: [...(d.args || [])], env: d.env }
      } else {
        launch = { command: 'npx', args: ['-y', d.package, ...(d.args || [])], env: d.env }
      }
    } else if (manifest.distribution.uvx?.package) {
      const d = manifest.distribution.uvx
      launch = { command: 'uvx', args: [d.package, ...(d.args || [])], env: d.env }
    }
  }
  launch = launch || {}
  if (!launch.command || typeof launch.command !== 'string') throw manifestError(id, 'launch.command is required')
  if (launch.args !== undefined && !(Array.isArray(launch.args) && launch.args.every(a => typeof a === 'string'))) throw manifestError(id, 'launch.args must be string[]')
  if (launch.env !== undefined && (typeof launch.env !== 'object' || Array.isArray(launch.env))) throw manifestError(id, 'launch.env must be an object')
  const meta = manifest._meta?.[META_KEY] || {}
  if (meta.protocol !== undefined && meta.protocol !== 'acp') throw manifestError(id, `protocol must be "acp", got ${JSON.stringify(meta.protocol)}`)
  if (meta.acpProtocolVersion !== undefined && meta.acpProtocolVersion !== ACP_PROTOCOL_VERSION) throw manifestError(id, `acpProtocolVersion must be ${ACP_PROTOCOL_VERSION}`)
  const mcp = meta.mcp || {}
  if (!MCP_TRANSPORTS.includes(mcp.transport)) throw manifestError(id, `mcp.transport must be one of ${MCP_TRANSPORTS.join('|')}`)
  if (mcp.ignoreAdvertisedCapability !== undefined && typeof mcp.ignoreAdvertisedCapability !== 'boolean') throw manifestError(id, 'mcp.ignoreAdvertisedCapability must be boolean')
  if (mcp.verifyListed !== undefined && typeof mcp.verifyListed !== 'boolean') throw manifestError(id, 'mcp.verifyListed must be boolean')
  if (meta.mode !== undefined && meta.mode !== null && (typeof meta.mode !== 'string' || !meta.mode)) throw manifestError(id, 'mode must be a non-empty string or null')
  if (!PERMISSION_POLICIES.includes(meta.permission)) throw manifestError(id, `permission must be one of ${PERMISSION_POLICIES.join('|')}`)
  if (meta.envAllowlist !== undefined && !(Array.isArray(meta.envAllowlist) && meta.envAllowlist.every(k => typeof k === 'string'))) throw manifestError(id, 'envAllowlist must be string[]')
  // Read-only lock keys (src/harness/manifest.mjs has the full check, including placeholders).
  if (meta.readOnlyMode !== undefined && meta.readOnlyMode !== null && (typeof meta.readOnlyMode !== 'string' || !meta.readOnlyMode.trim())) throw manifestError(id, 'readOnlyMode must be a non-empty string or null')
  if (meta.readOnlyWorkerTools !== undefined && typeof meta.readOnlyWorkerTools !== 'boolean') throw manifestError(id, 'readOnlyWorkerTools must be boolean')
  if (meta.readOnlySessionMeta !== undefined && meta.readOnlySessionMeta !== null && !plainObject(meta.readOnlySessionMeta)) throw manifestError(id, 'readOnlySessionMeta must be an object or null')
  const timeouts = { ...DEFAULT_TIMEOUTS }
  if (meta.timeouts !== undefined) {
    if (!meta.timeouts || typeof meta.timeouts !== 'object' || Array.isArray(meta.timeouts)) {
      throw manifestError(id, 'timeouts must be an object')
    }
    for (const [k, v] of Object.entries(meta.timeouts)) {
      if (!Object.hasOwn(DEFAULT_TIMEOUTS, k)) throw manifestError(id, `timeouts.${k} is an unknown field`)
      if (v === undefined) continue
      if (!Number.isSafeInteger(v) || v <= 0) throw manifestError(id, `timeouts.${k} must be a positive integer`)
      timeouts[k] = v
    }
  }
  const agentTurns = agentTurnLimits(meta.agentTurns, (field, msg) => { throw manifestError(id, `${field} ${msg}`) })
  const caps = meta.capabilities || {}
  for (const k of ['loadSession', 'resumeSession', 'usage', 'http_mcp']) {
    if (caps[k] !== undefined && typeof caps[k] !== 'boolean') throw manifestError(id, `capabilities.${k} must be boolean`)
  }
  // #58 capability matrix: true | false | "version"; absent = null (undeclared). Declarative only (see status.mjs).
  const matrix = {}
  for (const k of ['interject', 'checkpoint', 'compaction']) {
    if (caps[k] !== undefined && caps[k] !== true && caps[k] !== false && caps[k] !== 'version') throw manifestError(id, `capabilities.${k} must be true, false or "version"`)
    matrix[k] = caps[k] === undefined ? null : caps[k]
  }
  let redact = []
  if (meta.redact !== undefined) {
    try {
      compileRedactPatterns(meta.redact, { stringsOnly: true })
      redact = [...meta.redact]
    } catch (err) {
      if (err.reason === 'invalid-regex') throw manifestError(id, `redact regex invalid: ${err.message}`)
      throw manifestError(id, 'redact must be string[]')
    }
  }
  return Object.freeze({
    id,
    engine: String(meta.engine || id.replace(/-acp$/i, '')),
    name: String(manifest.name || id),
    command: launch.command,
    args: Object.freeze([...(launch.args || [])]),
    env: Object.freeze({ ...(launch.env || {}) }),
    envAllowlist: meta.envAllowlist ? Object.freeze([...meta.envAllowlist]) : null, // null = inherit process.env (K4 behaviour)
    mcp: Object.freeze({ transport: mcp.transport, ignoreAdvertisedCapability: mcp.ignoreAdvertisedCapability === true, verifyListed: mcp.verifyListed !== false }),
    permission: meta.permission,
    mode: meta.mode || null, // ACP session/set_mode modeId applied to every opened session; null = leave the agent's default
    // Read-only lock, applied to sessions opened with `readOnly` only. A manifest that declares none of the three keys
    // ignores the flag (readOnlyLock false): its sessions open exactly as before.
    readOnlyMode: meta.readOnlyMode || null, // set_mode for read-only sessions; a failure fails the open (fail-closed)
    readOnlyWorkerTools: meta.readOnlyWorkerTools === true, // read-only sessions may call READONLY_WORKER_MCP_TOOLS
    readOnlySessionMeta: plainObject(meta.readOnlySessionMeta) ? deepFreezeJson(structuredClone(meta.readOnlySessionMeta)) : null,
    readOnlyLock: Boolean(meta.readOnlyMode) || meta.readOnlyWorkerTools !== undefined || plainObject(meta.readOnlySessionMeta),
    timeouts: Object.freeze(timeouts),
    agentTurns, // limits for turns the engine starts by itself (#339, ./agent-turns.mjs); null = it never does
    capabilities: Object.freeze({
      loadSession: caps.loadSession === true,
      resumeSession: caps.resumeSession === true,
      usage: caps.usage !== false,
      http_mcp: caps.http_mcp === true,
    }),
    matrix: Object.freeze(matrix),
    redact: Object.freeze(redact),
  })
}

function deepFreezeJson(v) {
  if (v && typeof v === 'object') {
    for (const x of Object.values(v)) deepFreezeJson(x)
    Object.freeze(v)
  }
  return v
}

// The `_meta` of a read-only session: readOnlySessionMeta with `{cwd}` / `{tmpdir}`
// substituted. Each placeholder has the path as given and its realpath (macOS: /var → /private/var, /tmp →
// /private/tmp); inside an array a string becomes one entry per distinct variant, elsewhere the first variant is used.
// `{tmpdir}` is the agent process's TMPDIR (the kernel's, passed through envAllowlist), else os.tmpdir().
function pathVariants(p) {
  const raw = String(p || '').replace(/(.)\/+$/, '$1')
  if (!raw) return []
  let real = raw
  try { real = realpathSync(raw) } catch {}
  return [...new Set([raw, real])]
}

export function expandReadOnlySessionMeta(meta, { cwd = '', tmpdir: tmp = '' } = {}) {
  if (!plainObject(meta)) return null
  const vars = { cwd: pathVariants(cwd), tmpdir: pathVariants(tmp) }
  const variants = str => {
    let out = [str]
    for (const [k, list] of Object.entries(vars)) {
      if (!str.includes(`{${k}}`)) continue
      if (!list.length) throw new Error(`readOnlySessionMeta: {${k}} has no value for this session`)
      out = out.flatMap(s => list.map(v => s.split(`{${k}}`).join(v)))
    }
    return [...new Set(out)]
  }
  const walk = v => {
    if (typeof v === 'string') return variants(v)[0]
    if (Array.isArray(v)) return [...new Set(v.flatMap(x => (typeof x === 'string' ? variants(x) : [walk(x)])))]
    if (plainObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]))
    return v
  }
  return walk(meta)
}

const PERMISSION_KINDS = Object.freeze({ allow: ['allow_once', 'allow_always'], reject: ['reject_once', 'reject_always'] })

/**
 * G14: the option the policy picks. `allow` prefers allow_once over allow_always (a one-shot grant leaves no
 * standing rule in the agent's config), `reject` prefers reject_once. No option of the policy's side → null, and
 * the caller answers `cancelled`; the other side is never picked as a fallback.
 */
export function selectPermissionOption(options, policy) {
  if (!PERMISSION_POLICIES.includes(policy)) throw Object.assign(new Error(`permission policy must be one of ${PERMISSION_POLICIES.join('|')}`), { code: 'HARNESS_MANIFEST_INVALID' })
  const list = Array.isArray(options) ? options : []
  for (const kind of PERMISSION_KINDS[policy]) {
    const hit = list.find(o => String(o?.kind || '') === kind)
    if (hit) return hit
  }
  return null
}

/**
 * #132 What a session/request_permission asks for. Hermes raises the one ACP card for three things
 * (acp_adapter/gateway_server.py): an approval of a tool call (permissions.py, edit_approval.py: one allow option per
 * grant scope, then deny), a clarify question when the client declared no form elicitation (elicitation.py: one
 * `allow_once` per offered answer, then Skip as `reject_once`) and the warning of a guarded model pick
 * (`_model_confirmer`: "Switch anyway" / Cancel). Only an approval is a grant the role policy may give. Taking the
 * first allow option of the other two answers the user's question, or accepts the warning, in the user's place.
 * Read from Hermes' own structure only: the ids it gives these cards, or the raw input of a `kind: other` card
 * (Hermes' approvals carry `{command, description}` or `{tool, arguments}`). Hermes shapes, so the adapter applies this
 * to Hermes alone; another engine's cards stay approvals, whatever their options or tool arguments look like.
 * @returns {'approval'|'clarify'|'model-confirm'}
 */
export function classifyPermissionRequest(toolCall = {}) {
  const id = typeof toolCall?.toolCallId === 'string' ? toolCall.toolCallId : ''
  const raw = toolCall?.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput) ? toolCall.rawInput : {}
  const other = toolCall?.kind === undefined || toolCall?.kind === null || toolCall?.kind === 'other'
  if (id.startsWith('model-confirm-') || (other && Object.hasOwn(raw, 'model') && Array.isArray(raw.guards))) return 'model-confirm'
  if (id.startsWith('clarify-') || (other && typeof raw.question === 'string' && Array.isArray(raw.choices))) return 'clarify'
  return 'approval'
}

const SUBAGENT_TOOL_RE = /\b(delegate_task|spawn_agent|spawn_subagent|invoke_subagent|dispatch_agent|create_subagent|subagent|agent_spawn|multi_agent)\b|^(?:task|agent)(?:\s|$|:)/i
const FILE_OR_EXEC_KINDS = new Set(['read', 'edit', 'write', 'delete', 'move', 'patch', 'search', 'fetch', 'execute', 'think'])
const READ_ONLY_KINDS = new Set(['read', 'search', 'fetch', 'think'])
const REVIEWER_WRITE_KINDS = new Set(['edit', 'write', 'delete', 'move', 'patch'])
// #145: `merge` excludes only the exact read-only subcommand `git merge-base`; merge, merge-tree, merge-file stay writes.
const REVIEWER_WRITE_RE = /\b(write_file|edit_file|replace_file|create_file|delete_file|apply_patch|str_replace|notebook_edit|multi_edit|patch_file)\b|\b(?:rm\s+-[a-z]*[rf]|git\s+(?:add|commit|push|reset|checkout\s+--|clean|merge(?!-base(?![\w-]))|rebase|cherry-pick)|sed\s+-i|tee\s+)/i
// #145: the kernel's own MCP tools registered with `readOnly: true` (src/core/mcp-tools.mjs), addressed by the exact
// qualified name `mcp__<server>__<tool>` that agents such as kimi put in the tool title. Write tools of the same server
// are separate from this list. test/acp-permissions.test.mjs checks
// every entry against the live registry and the server name against MCP_SERVER_NAME.
export const KERNEL_MCP_SERVER_NAME = 'infinite-code'
export const REVIEWER_KERNEL_MCP_READ_TOOLS = Object.freeze([
  'list_projects', 'inspect_project_repo', 'list_agents', 'list_todos', 'get_todo_conversation', 'get_todo_detail',
  'get_todo_diff', 'get_system_config', 'list_memories', 'get_memory', 'list_schedules', 'list_documents', 'get_document',
  'get_topic_messages', 'list_cards', 'get_card', 'get_delivery_snapshot', 'list_artifacts', 'read_artifact',
])
const KERNEL_MCP_READ_TOOL_SET = new Set(REVIEWER_KERNEL_MCP_READ_TOOLS)
const KERNEL_MCP_QUALIFIED_RE = new RegExp(`^mcp__${KERNEL_MCP_SERVER_NAME}__([a-z_]+)$`)

// Only claude-agent-acp pairs a qualified name with the display title "infinite-code: <tool>".
// All other identity fields, when present, must agree on the exact qualified name.
export const CLAUDE_CODE_ENGINE = 'claude-code'
const KERNEL_MCP_IDENTITY_FIELDS = Object.freeze([
  c => c?.name, c => c?.toolName, c => c?.tool, c => c?.rawInput?.tool, c => c?.title,
])
function kernelMcpTool(toolCall, engine) {
  const ids = KERNEL_MCP_IDENTITY_FIELDS.map(read => read(toolCall)).filter(v => v !== undefined && v !== null)
  if (typeof ids[0] !== 'string') return ''
  const tool = KERNEL_MCP_QUALIFIED_RE.exec(ids[0])?.[1] || ''
  if (!tool) return ''
  if (engine === CLAUDE_CODE_ENGINE) {
    if ([toolCall.command, toolCall.input?.command, toolCall.rawInput?.command].some(v => v != null)) return ''
    if (toolCall.name === ids[0] && toolCall.title === `${KERNEL_MCP_SERVER_NAME}: ${tool}`) ids.pop()
  }
  return ids.every(id => id === ids[0]) ? tool : ''
}

// Only these explicit exceptions can reach the kernel's existing worker/role and scope checks.
export const READONLY_WORKER_MCP_TOOLS = Object.freeze(['propose_memory', 'ask_user', 'save_document'])
const READONLY_WORKER_MCP_TOOL_SET = new Set(READONLY_WORKER_MCP_TOOLS)

// The engine sandbox enforces filesystem permissions. This conservative check covers commands that
// still reach request_permission, where neither paths nor shell quoting can prove a write is safe.
export const READONLY_EXEC_WRITE_RE = new RegExp([
  String.raw`(?:^|[^<>&|0-9])\d*>>?(?!&)\s*(?!/dev/(?:null|stdout|stderr)(?![\w./-]))[^\s&|;<>()]`,
  String.raw`(?:^|[;&|({\s])(?:sudo\s+)?(?:rm|rmdir|mv|cp|touch|mkdir|ln|chmod|chown|chgrp|truncate|dd|install|unlink|shred|rsync|patch|tee)(?=\s|$)`,
  String.raw`\bsed\s+(?:-[a-zA-Z]*\s+)*-[a-zA-Z]*i`,
  String.raw`\bgit\s+(?:-[Cc]\s+\S+\s+|--[\w-]+(?:=\S+)?\s+)*(?:commit|add|push|reset|clean|rebase|cherry-pick|merge(?!-base(?![\w-]))|stash(?!\s+(?:list|show)\b)|restore|switch|apply|am|checkout|revert|init|clone|fetch|pull|gc|prune|rm|mv|update-ref|update-index|tag|branch|config|notes|worktree|submodule|replace|filter-branch|filter-repo)\b`,
  String.raw`\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|ci|add|remove|uninstall|un|update|up|upgrade|publish|link|unlink|version|pkg|dedupe|prune|init|create)\b`,
  String.raw`\b(?:pip3?|pipx|uv|poetry|brew|cargo|gem)\s+(?:install|uninstall|add|remove|update|upgrade|sync)\b`,
  String.raw`\b(?:perl|ruby)\s+-[a-zA-Z]*i`,
  String.raw`\b(?:python3?|node|ruby|perl|deno|bun)\b[^\n]*\s-(?:c|e|-eval)\b[^\n]*(?:open\([^)]*['"][wax+]|write_text|write_bytes|writeFile|appendFile|createWriteStream|unlink|rmSync|rmdirSync|mkdirSync|renameSync|copyFile|rmtree|os\.remove|os\.rename|os\.unlink|os\.mkdir|os\.makedirs|shutil\.)`,
  String.raw`\bcurl\b[^\n]*\s-(?:o|O|-output)\b`, String.raw`\bwget\b`,
].join('|'), 'i')
// Claude Code's sandbox asks for every outbound host as this permission-only tool.
const SANDBOX_NETWORK_TOOL = 'SandboxNetworkAccess'

// #190 antigravity (`agy acp`, manifest engine `antigravity`) shapes, read for that engine only. Recorded requests:
//  - `run_command` (kind execute) carries its command as rawInput.CommandLine, never `command`.
//  - a kernel MCP call is the generic `call_mcp_tool` (kind execute, title `MCP Tool <tool>`) whose rawInput is exactly
//    {ServerName, ToolName, Arguments}. The server is the session's kernel bridge: antigravity reports it as
//    `infinite-code` or with a suffix it adds itself, `infinite-code_<8 lowercase hex>`. Any other server name
//    (`infinite-code-x`, `infinite-code_<other suffix>`, ...) is not the kernel.
export const ANTIGRAVITY_ENGINE = 'antigravity'
const ANTIGRAVITY_RUN_COMMAND = 'run_command'
const ANTIGRAVITY_MCP_CALL = 'call_mcp_tool'
const ANTIGRAVITY_KERNEL_SERVER_RE = new RegExp(`^${KERNEL_MCP_SERVER_NAME}(?:_[0-9a-f]{8})?$`)
const ANTIGRAVITY_MCP_INPUT_KEYS = Object.freeze(['Arguments', 'ServerName', 'ToolName'])
const plainObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

// #356 Grok Build (`grok agent stdio`, manifest engine `grok`) names its tool only in `_meta["x.ai/tool"].name`. A
// subagent spawn is asked as kind `other` with a free-text title, so only rawInput.variant `Task` identifies it. The
// manifest also turns subagents off (GROK_SUBAGENTS=0); this check holds if a Grok version ignores that switch.
export const GROK_ENGINE = 'grok'
const GROK_SUBAGENT_VARIANT = 'Task'

// Grok's UseTool omits the usual mcp__ prefix. Require the recorded title and raw identity to agree,
// then let the same kernel read allowlist decide. Any extra identity or command is ambiguous.
function grokReadOnlyMcpTool(call) {
  const raw = call.rawInput
  const prefix = `${KERNEL_MCP_SERVER_NAME}__`
  if (call.kind !== 'other' || typeof raw.tool_name !== 'string' || !raw.tool_name.startsWith(prefix)) return ''
  if (call.title !== raw.tool_name || !plainObject(raw.tool_input) || Object.keys(raw).length !== 3) return ''
  if ([call.name, call.toolName, call.tool, call.input, call.command].some(v => v != null)) return ''
  return raw.tool_name.slice(prefix.length)
}

// The read-only kernel tool an antigravity `call_mcp_tool` names, or ''. Everything must match the recorded shape: the
// exact name, no other identity or command field, rawInput with exactly the three keys, a kernel bridge server, a
// listed read tool, object Arguments and the title `MCP Tool <ToolName>`.
function antigravityReadOnlyMcpTool(toolCall) {
  if (toolCall?.name !== ANTIGRAVITY_MCP_CALL) return ''
  if ([toolCall.toolName, toolCall.tool, toolCall.input, toolCall.command].some(v => v !== undefined && v !== null)) return ''
  const raw = toolCall.rawInput
  if (!plainObject(raw) || Object.keys(raw).sort().join() !== ANTIGRAVITY_MCP_INPUT_KEYS.join()) return ''
  if (typeof raw.ServerName !== 'string' || !ANTIGRAVITY_KERNEL_SERVER_RE.test(raw.ServerName)) return ''
  if (!KERNEL_MCP_READ_TOOL_SET.has(raw.ToolName) || !plainObject(raw.Arguments)) return ''
  return toolCall.title === `MCP Tool ${raw.ToolName}` ? raw.ToolName : ''
}

// Shared by the orchestrator, the persisted runtime and ACP. A reviewer agent may also act as chief or tidy.
export function isReadOnlySession(sessionRole, config, readOnly = false) {
  const role = String(sessionRole || '').trim().toLowerCase()
  if (role === 'reviewer' || role === 'memory-proposal') return true
  if (role !== 'builder' && role !== 'executor') return false
  return readOnly === true || String(config?.sandbox ?? config?.sandboxMode ?? '').trim() === 'read-only'
}

/**
 * Role guards for tools the agent submits to session/request_permission:
 *  - `builder` / `reviewer`: hard-reject subagent spawning / delegation tools to prevent runaway nested agent trees.
 *  - `reviewer`: reject writes and calls with insufficient information for the read-only check. Besides read-only
 *    kinds it allows `execute` with a known command that does not match the write rules, and the kernel's read-only
 *    MCP tools named exactly by every identity field the call carries (kind absent or `other`).
 * `streamedCommand` is the command parsed from the agent's streamed tool arguments (see mergePermissionToolCall). It is
 * consulted only when the call declares no rawInput / input / command of its own.
 * `engine` is the harness engine (manifest `engine`). For `antigravity` the command is the CommandLine of `run_command`
 * alone (#190 shapes above): any other tool, or a `command` the call also declares that differs from it, leaves the
 * command unknown. Its `call_mcp_tool` passes for the kernel's read-only tools. Other engines ignore both shapes.
 */
export function evaluatePermissionPolicy({ sessionRole = 'chief', policy = 'allow', toolCall = {}, engine = '', readOnly = false, allowWorkerTools = false } = {}) {
  const role = String(sessionRole || 'chief').trim().toLowerCase()
  if (role === 'memory-proposal') return { effectivePolicy: 'reject', reason: '记忆提案会话禁用所有工具' }
  const locked = readOnly === true && role !== 'chief' && role !== 'tidy'
  const guarded = role === 'reviewer' || locked
  const toolName = String(toolCall?.name || toolCall?.toolName || toolCall?.tool || toolCall?.rawInput?.tool || '').trim()
  const title = String(toolCall?.title || '').trim()
  const kind = typeof toolCall?.kind === 'string' ? toolCall.kind.trim().toLowerCase() : ''
  const antigravity = engine === ANTIGRAVITY_ENGINE
  const declared = ['rawInput', 'input', 'command'].some(key => toolCall?.[key] !== undefined && toolCall?.[key] !== null)
  const own = toolCall?.rawInput?.command ?? toolCall?.input?.command ?? toolCall?.command
  const line = toolCall?.name === ANTIGRAVITY_RUN_COMMAND ? toolCall?.rawInput?.CommandLine : undefined
  const command = !declared ? toolCall?.streamedCommand
    : !antigravity ? own
      : own === undefined || own === null || own === line ? line : undefined
  const cmd = typeof command === 'string' ? command.trim() : ''
  if (role === 'builder' || guarded) {
    const checkTitleForSubagent = !FILE_OR_EXEC_KINDS.has(kind)
    if (
      kind === 'subagent'
      || SUBAGENT_TOOL_RE.test(kind)
      || (toolName && SUBAGENT_TOOL_RE.test(toolName))
      || (checkTitleForSubagent && title && SUBAGENT_TOOL_RE.test(title))
      || (engine === GROK_ENGINE && toolCall?.rawInput?.variant === GROK_SUBAGENT_VARIANT)
    ) {
      return { effectivePolicy: 'reject', reason: '任务卡执行/审查会话禁止再自主派生子 Agent' }
    }
  }
  if (locked && toolName === SANDBOX_NETWORK_TOOL) {
    return { effectivePolicy: 'reject', reason: '只读会话默认拒绝沙箱命令访问网络' }
  }
  // An MCP identity must pass the list check even if a conflicting kind labels the call as a read or command.
  const grokMcp = engine === GROK_ENGINE && toolCall?.rawInput?.variant === 'UseTool'
  const mcpIdentity = grokMcp || (locked && KERNEL_MCP_IDENTITY_FIELDS.some(read => {
    const value = read(toolCall)
    return typeof value === 'string' && (value.startsWith('mcp__') || value.startsWith(`${KERNEL_MCP_SERVER_NAME}: `))
  }))
  if (guarded && (!READ_ONLY_KINDS.has(kind) || mcpIdentity)) {
    const who = role === 'reviewer' ? '独立审查' : '当前'
    const pass = basis => ({ effectivePolicy: policy, reason: policy === 'allow' ? `${who}只读放行：${basis}` : '' })
    const hay = [toolName, title, cmd].filter(Boolean).join(' ')
    const checkWrites = locked || engine === GROK_ENGINE
    if (REVIEWER_WRITE_KINDS.has(kind) || REVIEWER_WRITE_RE.test(hay) || (checkWrites && kind === 'execute' && READONLY_EXEC_WRITE_RE.test(cmd))) {
      return { effectivePolicy: 'reject', reason: `${who}会话处于只读模式，禁止修改文件或执行写命令` }
    }
    const mcpTool = grokMcp ? grokReadOnlyMcpTool(toolCall)
      : (kind === '' || kind === 'other') ? kernelMcpTool(toolCall, engine)
      : (antigravity && kind === 'execute') ? antigravityReadOnlyMcpTool(toolCall) : ''
    if (KERNEL_MCP_READ_TOOL_SET.has(mcpTool)) return pass(`内核只读 MCP 工具 ${mcpTool}`)
    if (locked && allowWorkerTools === true && READONLY_WORKER_MCP_TOOL_SET.has(mcpTool)) {
      return pass(`只读会话允许的内核 MCP 工具 ${mcpTool}`)
    }
    // A benign display title cannot establish the tool kind or the command to be executed.
    if (kind !== 'execute' || !cmd || mcpIdentity) {
      return { effectivePolicy: 'reject', reason: `${who}会话处于只读模式，无法确认工具类型或执行命令` }
    }
    return pass('命令未命中写操作规则')
  }
  return { effectivePolicy: policy, reason: '' }
}

const mcpInvalid = msg => Object.assign(new Error(`mcpServers: ${msg}`), { code: 'HARNESS_MCP_INVALID' })

function nameValueList(value, what, label) {
  if (value === undefined || value === null) return []
  if (Array.isArray(value)) {
    return value.map((p, i) => {
      if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.name !== 'string' || typeof p.value !== 'string') {
        throw mcpInvalid(`${label}.${what}[${i}] must be {name, value} with string fields (ACP ${what === 'headers' ? 'HttpHeader' : 'EnvVariable'}), got ${JSON.stringify(p)?.slice(0, 80)}`)
      }
      return { name: p.name, value: p.value }
    })
  }
  if (typeof value === 'object') {
    return Object.entries(value).map(([name, v]) => {
      if (typeof v !== 'string') throw mcpInvalid(`${label}.${what}.${name} must be a string`)
      return { name, value: v }
    })
  }
  throw mcpInvalid(`${label}.${what} must be an array of {name, value}`)
}

/**
 * ACP requires an absolute McpServerStdio command. Keep explicit paths intact, including ones
 * installed in the agent's own environment. Relative paths have no stable meaning in its cwd.
 */
export function resolveMcpCommand(command, {
  PATH = process.env.PATH || '',
  PATHEXT = process.env.PATHEXT,
  platform = process.platform,
} = {}) {
  if (isAbsolute(command)) return command
  if (/[\\/]/.test(command)) return null
  return findExecutable(command, { PATH, PATHEXT }, platform, { requireMode: false })
}

/**
 * One kernel MCP entry → the ACP McpServer shape (schema-v1.36.1 McpServerHttp / McpServerSse / McpServerStdio):
 * http/sse `{type, name, url, headers:[{name,value}]}`, stdio `{name, command(absolute), args:[], env:[{name,value}]}`.
 * Object maps for headers/env are converted; anything else is refused with HARNESS_MCP_INVALID.
 */
export function normalizeMcpServer(server, i = 0, lookup = {}) {
  const label = `mcpServers[${i}]`
  if (!server || typeof server !== 'object' || Array.isArray(server)) throw mcpInvalid(`${label} must be an object`)
  if (typeof server.name !== 'string' || !server.name) throw mcpInvalid(`${label}.name is required`)
  if (server.type === 'http' || server.type === 'sse') {
    if (typeof server.url !== 'string' || !/^https?:\/\//.test(server.url)) throw mcpInvalid(`${label}.url must be an http(s) URL`)
    return { type: server.type, name: server.name, url: server.url, headers: nameValueList(server.headers, 'headers', label) }
  }
  if (server.type !== undefined && server.type !== 'stdio') throw mcpInvalid(`${label}.type must be http, sse or absent (stdio)`)
  if (typeof server.command !== 'string' || !server.command) throw mcpInvalid(`${label}.command is required for stdio`)
  const command = resolveMcpCommand(server.command, lookup)
  if (!command) throw mcpInvalid(`${label}.command must be an absolute path; ${JSON.stringify(server.command)} is not one and was not found on PATH`)
  const args = server.args ?? []
  if (!Array.isArray(args) || !args.every(a => typeof a === 'string')) throw mcpInvalid(`${label}.args must be string[]`)
  return { name: server.name, command, args: [...args], env: nameValueList(server.env, 'env', label) }
}

/**
 * @param {{
 *   manifest: object, cwd?: string, env?: Record<string,string>, log?: object, frameLog?: string|null,
 *   permission?: 'allow'|'reject', mode?: string|null, clientFactory?: Function,
 *   prepareEnv?: () => Promise<{ env?: Record<string,string>, isolation?: object }>,
 *   mcpListed?: (o: { sessionId: string, since: number, waitMs: number, signal: AbortSignal }) => boolean|Promise<boolean>,
 *   sessionCloseEngines?: string[],
 * }} opts
 */
function createSingleAcpAdapter({
  manifest,
  cwd,
  env,
  log = console,
  frameLog = null,
  permission, // overrides manifest permission (e.g. INFINITE_CODE_PERMISSION); default comes from the manifest
  mode, // overrides manifest mode (INFINITE_CODE_ACP_MODE); null/'' = no session/set_mode
  clientFactory = createAcpClient,
  prepareEnv = async () => ({}),
  // MCP self-check: did the agent fetch tools/list for this kernel session at/after `since`? Asked once per opened
  // session; the kernel's bridge answers when it happens, or false after `waitMs` / on `signal`, and rejects with
  // `revoked` when the session was removed (bridge.whenToolsListed). Absent → no check (tests, or a harness whose MCP
  // side is not ours).
  mcpListed = null,
  reprobeCatalog = null,
  autoModeRetryDelayMs = AUTO_MODE_CLASSIFIER_RETRY_DELAY_MS,
  commandGraceMs = COMMAND_GRACE_MS,
  sessionCloseEngines = [], // #417 harness ids or engines the user adds to SESSION_CLOSE_ENGINES
} = {}) {
  const m = resolveAcpManifest(manifest)
  const resolvedMode = mode !== undefined ? mode : resolveAcpModeOverride(m, env)
  const modeId = resolvedMode === undefined ? m.mode : (resolvedMode || null)
  const policy = permission === undefined || permission === null || permission === '' ? m.permission : permission
  if (!PERMISSION_POLICIES.includes(policy)) throw manifestError(m.id, `permission override must be one of ${PERMISSION_POLICIES.join('|')}`)
  const retryDelayMs = normalizeAutoModeRetryDelayMs(autoModeRetryDelayMs)
  const autoModeMetrics = createAutoModeClassifierMetrics()
  const retryWaiters = new Map() // kernelId -> Set<() => void> for abortable retry backoff
  const listWaits = new Set() // AbortControllers of the MCP self-checks in progress (waitListed)
  const turnCommands = createTurnCommands({ harness: m.id, log, graceMs: commandGraceMs })

  function wakeRetryWaiters(kernelId = null) {
    if (kernelId !== null && kernelId !== undefined) {
      const set = retryWaiters.get(String(kernelId))
      if (!set) return
      retryWaiters.delete(String(kernelId))
      for (const wake of set) { try { wake() } catch {} }
      return
    }
    for (const set of retryWaiters.values()) {
      for (const wake of set) { try { wake() } catch {} }
    }
    retryWaiters.clear()
  }

  function waitRetryBackoff(kernelId, ms, aborted) {
    if (aborted()) return Promise.resolve(false)
    if (!(ms > 0)) return Promise.resolve(!aborted())
    const key = String(kernelId)
    return new Promise(resolve => {
      let done = false
      let timer = null
      const finish = () => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        const set = retryWaiters.get(key)
        set?.delete(finish)
        if (set && !set.size) retryWaiters.delete(key)
        resolve(!aborted())
      }
      if (!retryWaiters.has(key)) retryWaiters.set(key, new Set())
      retryWaiters.get(key).add(finish)
      timer = setTimeout(finish, ms)
    })
  }

  const listeners = new Set()
  const sessions = new Map() // kernel sessionId -> { cwd, models, currentModelId, currentEffort, configOptions, availableCommands, mcpServers, acpSessionId }
  const prompts = new Set() // In-flight wire requests, including compact and internal slash commands
  const stops = new Set() // Cancellation deadlines are bounded. Ownership lasts until confirmed stop.
  // Told synchronously whenever a stop record or an in-flight Hermes turn is created or released (onStopChange), so
  // the runtime persists both the moment they exist instead of at shutdown.
  const stopListeners = new Set()
  // #130: Hermes turns whose session/prompt went out and whose own reply has not come back. The record goes only with
  // that reply, or by becoming an unconfirmed stop (releasePrompt) when this process gives the turn up.
  const gatewayTurns = new Set()
  // #339: session entries inside runTurn after their prompt was answered or refused. Nothing of theirs is in `prompts`
  // then, but the engine is still working for them, so the process must not be recycled. #362: also the watch of a
  // compaction that goes on after its reply.
  const following = new Set()
  const epochs = new Map() // A cancel invalidates even operations still awaiting their first session lookup.
  const parking = new Map() // #417 kernel sessionId -> its session/close on the wire; opening the session again waits for it
  const gateway = m.engine === 'hermes' || m.id === 'hermes-acp'
  const isDsh = m.id === 'dsh-acp' || m.engine === 'dsh'
  // #130 round 8: what proves a Hermes gateway turn ended. Hermes runs the turn in its gateway, and the answer to its
  // session/prompt settles it only when it is a terminal answer: a stopReason the protocol defines, or the error
  // Hermes raises from its terminal branch for an admitted turn that failed (`admitted_turn_failed`,
  // acp_adapter/gateway_server.py). Its other errors (the link to the gateway lost, a turn whose outcome is unknown),
  // any other JSON-RPC error and a success without a valid stopReason leave the turn possibly running or queued: a
  // numeric error code proves nothing by itself. One kind of request admits no gateway turn at all: Hermes answers
  // /model and /compress itself, as `session.mutate` calls of its local command table, before any prompt.submit
  // (acp_adapter/gateway_commands.py ROUTES, gateway_server.py prompt). An error answering one of those (`local`) is
  // that request's terminal answer; a success still needs its stopReason, and no answer at all still holds. Other ACP
  // agents run the turn in their own process; any answer settles it, as before.
  const terminalAnswer = ({ result, error } = {}, local = false) => !gateway
    || (error ? local || error.data?.details === 'admitted_turn_failed' : ACP_STOP_REASONS.has(result?.stopReason))
  const streamedArgs = m.engine === 'kimi' // #145: permission checks may read the command from streamed tool arguments
  const byAcpId = new Map() // ACP sessionId -> kernel sessionId (updates arrive keyed by the ACP id)
  const detached = new Map() // kernel sessionId -> { acpSessionId, cwd, mcpServers, prompting } of sessions whose process died (G13)
  const muted = new Set() // ACP session ids whose history session/load is replaying; not part of any run
  const internalCaptures = new Map() // ACP sessionId -> { text: string[], configUpdated: boolean, currentModelId: string, currentEffort: string }
  // ACP sessionId -> { commands: Set<string>, configOptions?: any[] } for session-state updates that arrive before
  // createSession registers the session (agents send available_commands_update right after the session/new reply,
  // often in the same stdout chunk); merged into the entry on registration instead of being dropped.
  const earlyState = new Map()
  const unknownKinds = new Set()
  let client = null
  let hasDshApiKey = false
  let starting = null
  let disposed = false
  let draining = null
  const pendingRpcs = new Set() // non-prompt requests on the current shared client
  let activity = 0
  let generation = 0
  let opening = 0 // concurrent createSession calls in flight; guards restartClient against cutting another open
  let agentInfo = null
  let agentCapabilities = null
  let lastModels = []
  let catalogSeq = 0
  let dshAuthFp = ''
  let dshEnvSnapshot = null
  let catalogStale = false
  let catalogStaleReason = ''
  let deferredCatalogRestart = false
  let expectedCatalog = null
  let catalogReprobe = typeof reprobeCatalog === 'function' ? reprobeCatalog : null
  let restarting = null
  let activeSetModel = 0
  const catalogListeners = new Set()
  const acpCatalogListeners = new Set()
  let profileId = ''
  let lastCatalog = null
  let lastAcpCatalog = null
  function publishAcpCatalog(models, authoritative = true) {
    if (gateway || retiring || !Array.isArray(models) || !models.length) return
    catalogSeq += 1
    lastAcpCatalog = {
      models,
      seq: catalogSeq,
      authoritative: Boolean(authoritative),
      ...(isDsh && dshAuthFp ? { authFingerprint: dshAuthFp } : {}),
    }
    for (const fn of acpCatalogListeners) { try { fn(lastAcpCatalog) } catch { log.warn?.('[acp] catalog listener failed') } }
  }
  function reportCatalog(models, configOptions, owner = null) {
    if (!gateway || retiring) return
    const option = configOptions.find(o => o && (o.id === 'reasoning_effort' || o.id === 'thought_level' || o.category === 'thought_level'))
    const sharedEfforts = option ? normalizeEfforts(flattenAcpConfigOptions(option.options)) : undefined
    if (!models.length && !option) return
    if (owner && (owner.profileId !== profileId || owner.generation !== generation)) return
    lastCatalog = { binaryId, profileId: owner?.profileId || profileId, models, ...(option ? { sharedEfforts } : {}) }
    for (const fn of catalogListeners) { try { fn(lastCatalog) } catch { log.warn?.('[acp] catalog listener failed') } }
  }
  let isolation = null
  // #58 availability as measured by this process (src/harness/status.mjs): unknown until a session opens.
  let health = { state: 'unknown', reason: '', stage: '', at: 0 }
  const setHealth = (state, reason, stage) => { health = { state, reason: String(reason || ''), stage, at: Date.now() } }
  const failHealth = (err, stage) => { const c = classifyHarnessAvailability(err); setHealth(c.state, c.reason, stage) }

  const emit = event => {
    for (const fn of listeners) { try { fn(event) } catch (err) { log.warn?.('[acp] update listener failed', { error: String(err?.message || err) }) } }
  }
  const emitFor = (acpSessionId, event) => emit({ ...event, sessionId: byAcpId.get(acpSessionId) || acpSessionId, acpSessionId })

  function applyConfigOptions(sess, configOptions, { publish = true } = {}) {
    const modelOpt = configOptions.find(o => o && (o.id === 'model' || o.category === 'model'))
    const effortOpt = configOptions.find(o => o && (o.id === 'reasoning_effort' || o.id === 'thought_level' || o.category === 'thought_level'))
    sess.configOptions = configOptions
    sess.configUpdates = (sess.configUpdates || 0) + 1 // #132 setModel: did a readback arrive while its request ran
    if (gateway) reportCatalog([], configOptions, sess.catalogOwner)
    if (modelOpt && Array.isArray(modelOpt.options) && modelOpt.options.length) {
      const updated = extractSessionModelMeta({ configOptions }, m.engine)
      if (updated.models.length) {
        const merged = mergeModelEntries(sess.models?.length ? sess.models : lastModels, updated.models)
        if (merged.length) {
          sess.models = merged
          lastModels = merged
          if (publish) publishAcpCatalog(merged, true)
        }
      }
    }
    if (modelOpt?.currentValue) {
      sess.currentModelId = String(modelOpt.currentValue)
      sess.contextWindow = resolveModelContextWindow(sess.models?.length ? sess.models : lastModels, sess.currentModelId)
    }
    if (effortOpt?.currentValue !== undefined) sess.currentEffort = String(effortOpt.currentValue || '')
  }

  // A lost reply can still leave an override on the ACP session. Keep this with the resumable id.
  const pinOf = entry => ({
    ...(entry.effortPinned === undefined ? {} : { effortPinned: entry.effortPinned }),
    ...(entry.resetMismatch ? { resetMismatch: entry.resetMismatch } : {}),
  })
  const effortOption = entry => entry.configOptions?.find(o => o && (o.id === 'reasoning_effort' || o.id === 'thought_level' || o.category === 'thought_level'))
  // Hermes omits default while a level is set. Every other engine must explicitly offer it.
  const supportsDefault = opt => Boolean(opt && (gateway || flattenAcpConfigOptions(opt.options).some(o => o.value === 'default')))
  const effortResettable = entry => entry.effortPinned && supportsDefault(effortOption(entry))

  function childEnv(prepared) {
    const picked = {}
    if (m.envAllowlist) for (const k of m.envAllowlist) if (process.env[k] !== undefined) picked[k] = process.env[k]
    return { ...picked, ...m.env, ...(env || {}), ...(prepared?.env || {}) }
  }

  // What brings a session back later: here after its process is gone or it was closed (#417), or on another instance.
  const sessionRecord = entry => ({
    acpSessionId: entry.acpSessionId,
    cwd: entry.cwd,
    mcpServers: entry.mcpServers,
    sessionRole: entry.sessionRole || 'chief',
    prompting: entry.prompting > 0,
    ...(entry.currentModelId ? { currentModelId: entry.currentModelId } : {}),
    ...pinOf(entry),
    ...(entry.readOnly ? { readOnly: true } : {}), // the lock goes along
  })

  // G13: the process is gone. Live ACP sessions died with it; remember their ids so the next createSession (or
  // prompt) can resume them, drop the client and clear agentInfo so detect() re-probes instead of reporting a dead
  // engine as installed.
  function onClientExit(gen, err, restarting = false) {
    // Hermes keeps a turn in its gateway after the viewing process dies. Every turn this process still
    // carried gets a stop identity, so its kernel session stays reserved without terminal evidence. A replacement
    // (restarting) is no exception: the turns of the process being replaced outlive it just the same.
    if (gateway && gen === generation) {
      for (const turn of prompts) if (turn.kernelId) turn.stop ??= trackStop(turn.kernelId, turn.entry)
    }
    if (!restarting) finishProcessStops(gen, 'exited')
    if (gen !== generation || !client) return
    for (const turn of prompts) releasePrompt(turn, 'exiting')
    pendingRpcs.clear()
    client = null
    agentInfo = null
    agentCapabilities = null
    for (const [sid, entry] of sessions) {
      entry.exitError = err
      detached.set(sid, sessionRecord(entry))
    }
    const n = sessions.size
    sessions.clear()
    byAcpId.clear()
    muted.clear()
    internalCaptures.clear()
    earlyState.clear()
    wakeRetryWaiters()
    ;(retiring ? log.info : log.warn)?.call(log, `[acp] ${m.id} process exited; ${n} session(s) detached, ${retiring ? 'its install was replaced: nothing respawns here' : 'next call respawns'}`, { error: String(err?.message || err) })
  }

  // Decides before its first await, in the call stack that read the request: frames behind it cannot change the answer.
  async function answerPermission(params, gen) {
    const acpSessionId = String(params?.sessionId || '')
    const sess = sessions.get(byAcpId.get(acpSessionId))
    const stopped = stoppedWork(sess)
    if (stopped) {
      const title = String(params?.toolCall?.title || params?.toolCall?.toolCallId || 'tool').slice(0, 120)
      log.info?.(`[acp] permission cancelled: ${title} — it may belong to a turn the user has stopped`, { harness: m.id, sessionId: acpSessionId })
      if (sess.withheld) emitFor(acpSessionId, { type: 'status', phase: 'working', message: `permission cancelled: ${title} — 无法确认它不属于已停止的回合，已取消；${stopped.backgroundTasks ? '已停止的后台任务结束后' : '本轮正常结束后'}恢复` })
    }
    if (!sess || gen !== generation || draining || stopped || [...stops].some(s => s.gen === gen && s.acpId === acpSessionId)) {
      return { outcome: { outcome: 'cancelled' } }
    }
    const sessionRole = sess.sessionRole
    const toolCall = mergePermissionToolCall(sess.toolCalls, params.toolCall || {})
    const title = String(toolCall.title || toolCall.kind || toolCall.toolCallId || 'tool').slice(0, 120)
    // #132 A Hermes question for the user or model warning is never answered from the role policy: the kernel has no
    // way to put it in front of the user while the request waits, so it takes the card's own explicit "no" (Skip /
    // Cancel), or answers cancelled when the card offers none. Hermes reads either as skipped / not confirmed. Other
    // engines keep the policy for every card.
    const asks = gateway ? classifyPermissionRequest(toolCall) : 'approval'
    if (asks !== 'approval') {
      const option = selectPermissionOption(params?.options, 'reject')
      const reason = asks === 'clarify'
        ? '澄清问题需要用户本人作答，WishRun 不代选答案，已显式跳过'
        : '模型警告需要用户本人确认，WishRun 不代为同意，已取消切换'
      const decision = `${option ? `${asks === 'clarify' ? 'skipped' : 'rejected'} (${option.kind})` : 'cancelled'} [${asks}] — ${reason}`
      if (asks === 'model-confirm') {
        const raw = toolCall.rawInput && typeof toolCall.rawInput === 'object' ? toolCall.rawInput : {}
        sess.modelWarning = { title, model: String(raw.model || ''), provider: String(raw.provider || '') }
      }
      log.info?.(`[acp] permission ${decision}: ${title}`, { harness: m.id, asks, sessionRole, sessionId: acpSessionId, optionId: option?.optionId ?? null })
      if (acpSessionId) emitFor(acpSessionId, { type: 'status', phase: 'working', message: `permission ${decision}: ${title}` })
      if (!option) return { outcome: { outcome: 'cancelled' } }
      return { outcome: { outcome: 'selected', optionId: option.optionId ?? option.id ?? option.kind } }
    }
    const { effectivePolicy, reason: guardReason } = evaluatePermissionPolicy({
      sessionRole, policy, toolCall, engine: m.engine,
      readOnly: sess.readOnly, allowWorkerTools: m.readOnlyWorkerTools,
    })
    const option = selectPermissionOption(params?.options, effectivePolicy)
    const decision = option
      ? `${effectivePolicy === 'allow' ? 'allowed' : 'rejected'} (${option.kind})${guardReason ? ` — ${guardReason}` : ''}`
      : `cancelled (no ${effectivePolicy} option offered)${guardReason ? ` — ${guardReason}` : ''}`
    log.info?.(`[acp] permission ${decision}: ${title}`, { harness: m.id, policy: effectivePolicy, sessionRole, sessionId: acpSessionId, optionId: option?.optionId ?? null })
    if (acpSessionId) emitFor(acpSessionId, { type: 'status', phase: 'working', message: `permission ${decision}: ${title}` })
    if (!option) return { outcome: { outcome: 'cancelled' } }
    return { outcome: { outcome: 'selected', optionId: option.optionId ?? option.id ?? option.kind } }
  }

  // #132 ACP form elicitation (Hermes asks its clarify questions this way once the client declares `elicitation.form`,
  // acp_adapter/elicitation.py). Nothing here can show the form to the user while the request waits, so the answer is
  // always an explicit decline (cancel when the session is not ours or is stopping); Hermes records the question as
  // skipped. Never `accept`: any content would be an answer the user did not give.
  function answerElicitation(params, gen) {
    const acpSessionId = String(params?.sessionId || '')
    const sess = sessions.get(byAcpId.get(acpSessionId))
    const ours = Boolean(sess) && gen === generation && !draining && ![...stops].some(s => s.gen === gen && s.acpId === acpSessionId)
    const question = String(params?.message || '').replace(/\s+/g, ' ').trim().slice(0, 120) || 'question'
    const action = ours ? 'decline' : 'cancel'
    const decision = `${action === 'decline' ? 'declined' : 'cancelled'} [clarify] — 澄清问题需要用户本人作答，WishRun 不代答，已显式跳过`
    log.info?.(`[acp] elicitation ${decision}: ${question}`, { harness: m.id, sessionId: acpSessionId, mode: String(params?.mode || '') })
    if (ours) emitFor(acpSessionId, { type: 'status', phase: 'working', message: `elicitation ${decision}: ${question}` })
    return { action }
  }

  // #339 What the user has stopped after the reply. Kimi can cancel neither a turn it started itself nor a background task,
  // so both run on. As long as either field below is set, whatever arrives is dropped and every approval request is
  // cancelled. Only runTurn clears them, and never on a timer. Both hold the watch of the stopped run:
  //   • `entry.stoppedTurn`: the turn. Over when a prompt is sent after its end signal with no task left (watch.over), or
  //     when a prompt sent earlier is answered by a turn of its own (isTurnReply).
  //   • `entry.stoppedBackground`: the tasks that have not reported by then. A task may take minutes, so it outlasts any
  //     number of answered prompts, and only its own notification turn settles it (watch.passed).
  const stoppedWork = entry => entry?.stoppedTurn || entry?.stoppedBackground || null

  // `entry.withheld` exists while a prompt sent under that isolation is unanswered. Its frames cannot be told from those of
  // the stopped work. A usage_update ends an earlier turn, as the prompt's own comes after its reply: what precedes it is
  // dropped, what follows is kept until the reply says whose it was.
  function withhold(sess, acpSessionId, update) {
    const held = sess.withheld
    if (update?.sessionUpdate === 'usage_update') {
      held.over = true
      held.frames.length = 0
    } else if (mapSessionUpdate(update).length) { // progress frames show nothing and can be many megabytes
      if (!held.over) held.dropped++
      else if (held.frames.push(update) === 1) {
        emitFor(acpSessionId, { type: 'status', phase: 'working', message: '上次停止后引擎可能还有未结束的回合：本轮输出在引擎回包后一并显示，期间的权限请求会自动取消' })
      }
    }
    emitFor(acpSessionId, { type: 'prompt.held' })
  }

  /** What one session/update means for the run: last step of onNotification. */
  function takeUpdate(sess, kid, acpSessionId, update) {
    const kind = update?.sessionUpdate
    if (sess?.agentTurn?.observe(update)) wakeRetryWaiters(kid)
    if (stoppedWork(sess)) return
    if (sess && sess.turnTail) trackTurnTail(sess.turnTail, kind, update)
    if (sess && sess.autoModeTurn && (kind === 'tool_call' || kind === 'tool_call_update')) {
      const hit = sess.autoModeTurn.observeUpdate(kind, update)
      if (hit?.transient) {
        autoModeMetrics.recordTransientBlock({ sessionId: kid, kind: hit.kind, reason: hit.reason, toolName: hit.toolName })
        log.warn?.(`[acp] ${m.id}: auto-mode classifier transient block observed on tool call`, {
          harness: m.id, sessionId: kid, acpSessionId, toolName: hit.toolName, callId: hit.callId, kind: hit.kind, reason: hit.reason,
        })
      } else if (hit?.realDenial) {
        autoModeMetrics.recordRealDenial({ sessionId: kid, kind: hit.kind, reason: hit.reason, toolName: hit.toolName })
      }
    }
    if (!isKnownSessionUpdate(kind) && !unknownKinds.has(String(kind))) {
      unknownKinds.add(String(kind))
      log.warn?.(`[acp] ${m.id} sent a session/update kind outside ACP v1: ${String(kind).slice(0, 80)} (dropped)`)
    }
    if (!m.capabilities.usage && kind === 'usage_update') return
    // hermes-acp only: the tail frame repeating the streamed reply behind a "💭 reasoning" block is dropped
    // (or cut to its unstreamed suffix); agent_thought_chunk is untouched.
    const mapped = sess && sess.reasoningTail ? filterHermesReasoningTail(sess.reasoningTail, update) : update
    if (!mapped) return
    for (const event of mapSessionUpdate(mapped)) emitFor(acpSessionId, event)
  }

  function makeClient(envForChild, gen, command) {
    return clientFactory({
      command: command || windowsLaunchCommand(manifest, m.command, { ...process.env, ...envForChild }),
      args: [...m.args],
      cwd,
      env: envForChild,
      inheritEnv: !m.envAllowlist,
      redactPatterns: m.redact,
      log,
      frameLog,
      // `hermes acp` starts the shared gateway, a daemon other Hermes clients use too, as a child of its own.
      keepDetached: gateway,
      onExit: err => onClientExit(gen, err),
      onStderrActivity(bytes) {
        if (gen !== generation || !(bytes > 0) || prompts.size !== 1) return
        const [only] = prompts
        if (only?.entry) only.entry.outputBytes = (only.entry.outputBytes || 0) + bytes
      },
      onNotification(method, params) {
        if (method !== 'session/update' || gen !== generation) return
        activity++
        const acpSessionId = String(params.sessionId || '')
        if (!acpSessionId) return
        const update = params.update
        const kind = update?.sessionUpdate
        const kid = byAcpId.get(acpSessionId)
        const sess = kid ? sessions.get(kid) : null
        if (sess && gen === generation && (kind === 'tool_call' || kind === 'tool_call_update')) {
          const reviewer = String(sess.sessionRole || '').trim().toLowerCase() === 'reviewer' || sess.readOnly === true
          mergePermissionToolCall(sess.toolCalls, update, kind === 'tool_call', streamedArgs && reviewer)
        }
        const early = () => {
          if (!earlyState.has(acpSessionId)) earlyState.set(acpSessionId, { commands: new Set() })
          return earlyState.get(acpSessionId)
        }
        if (kind === 'available_commands_update' && Array.isArray(update?.availableCommands)) {
          const target = sess ? sess.availableCommands : early().commands
          for (const cmd of update.availableCommands) {
            if (cmd?.name) target.add(String(cmd.name))
          }
        }
        if (kind === 'config_option_update' && Array.isArray(update?.configOptions)) {
          const effortOpt = update.configOptions.find(o => o && (o.id === 'reasoning_effort' || o.id === 'thought_level' || o.category === 'thought_level'))
          const modelOpt = update.configOptions.find(o => o && (o.id === 'model' || o.category === 'model'))
          if (sess) applyConfigOptions(sess, update.configOptions)
          else early().configOptions = update.configOptions
          const cap = internalCaptures.get(acpSessionId)
          if (cap) {
            cap.configUpdated = true
            if (modelOpt?.currentValue) cap.currentModelId = String(modelOpt.currentValue)
            if (effortOpt?.currentValue !== undefined) cap.currentEffort = String(effortOpt.currentValue || '')
          }
        }
        const cap = internalCaptures.get(acpSessionId)
        if (cap) {
          if (kind === 'agent_message_chunk' && update?.content?.type === 'text' && update.content.text) {
            cap.text.push(String(update.content.text))
          }
          return
        }
        if (muted.has(acpSessionId)) return
        if (sess && (
          kind === 'agent_message_chunk'
          || kind === 'agent_thought_chunk'
          || kind === 'tool_call'
          || (kind === 'tool_call_update' && (update?.status === 'in_progress' || update?.status === 'completed' || update?.status === 'failed'))
          || kind === 'usage_update'
          || kind === 'subagent_update'
          || kind === 'session_message'
          || kind === 'session_message_chunk'
        )) {
          sess.lastUpdateAt = Date.now()
        }
        if (sess) {
          let chunkBytes = 0
          if ((kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') && typeof update?.content?.text === 'string' && update.content.text) {
            chunkBytes = Buffer.byteLength(update.content.text)
          } else if (kind === 'tool_call_update') {
            if (Array.isArray(update?.content)) {
              for (const item of update.content) {
                const txt = item?.content?.text ?? item?.text
                if (typeof txt === 'string' && txt) chunkBytes += Buffer.byteLength(txt)
              }
            }
            if (typeof update?.rawOutput === 'string' && update.rawOutput) {
              chunkBytes += Buffer.byteLength(update.rawOutput)
            } else if (update?.rawOutput && typeof update.rawOutput === 'object') {
              try { chunkBytes += Buffer.byteLength(JSON.stringify(update.rawOutput)) } catch {}
            }
          }
          if (chunkBytes > 0) sess.outputBytes = (sess.outputBytes || 0) + chunkBytes
        }
        stoppedWork(sess)?.observe(update)
        if (sess?.reclaimed?.ended && !sess.prompting && (kind === 'agent_thought_chunk' || kind === 'agent_message_chunk' || kind === 'tool_call')) {
          cancelOwnTurn(sess)
        }
        if (sess?.compaction?.observe(update)) wakeRetryWaiters(kid)
        if (sess?.withheld) withhold(sess, acpSessionId, update)
        else takeUpdate(sess, kid, acpSessionId, update)
      },
      async onRequest(method, params) {
        if (gen === generation) activity++
        if (method === 'session/request_permission') return answerPermission(params, gen)
        if (method === 'elicitation/create') return answerElicitation(params, gen)
        if (method === 'fs/read_text_file' || method === 'fs/write_text_file') {
          throw Object.assign(new Error('kernel does not grant fs capability'), { code: 'UNSUPPORTED' })
        }
        throw Object.assign(new Error(`unsupported client request: ${method}`), { code: 'UNSUPPORTED' })
      },
    })
  }

  async function spawnClient(extraEnv = null, retriedNpx = false) {
    // Optional per-adapter environment hook (default: inherit caller environment without modifying HERMES_HOME).
    const prepared = await prepareEnv()
    if (disposed) throw new Error(`${m.id}: adapter disposed`)
    isolation = prepared?.isolation || { enabled: false }
    const gen = ++generation
    const baseEnv = childEnv(prepared)
    let command
    if (gateway) {
      // Bind reports to the process, even if active_profile changes while it runs.
      const child = m.envAllowlist ? baseEnv : { ...process.env, ...baseEnv }
      const childHome = process.platform === 'win32'
        ? (child.USERPROFILE || child.HOME || undefined)
        : (child.HOME || undefined)
      const nextId = hermesProfileId(resolveHermesDiscoveryHome({ env: child, ...(childHome ? { home: childHome } : {}), cwd, args: m.args }))
      launchEnv = baseEnv
      command = hermesCommand()
      const nextBinary = hermesBinaryId(command)
      if (nextId !== profileId || nextBinary !== binaryId) { lastModels = []; lastCatalog = null }
      binaryId = nextBinary
      profileId = nextId
    }
    if (m.engine === 'dsh') hasDshApiKey = Boolean(baseEnv.DEEPSEEK_API_KEY ?? (m.envAllowlist ? '' : process.env.DEEPSEEK_API_KEY))
    if (isDsh) {
      const child = m.envAllowlist ? baseEnv : { ...process.env, ...baseEnv }
      const childHome = process.platform === 'win32'
        ? (child.USERPROFILE || child.HOME || undefined)
        : (child.HOME || undefined)
      dshEnvSnapshot = { env: child, ...(childHome ? { home: childHome } : {}) }
      const nextAuthFp = authFingerprintFor(manifest, dshEnvSnapshot)
      if (dshAuthFp && nextAuthFp && dshAuthFp !== nextAuthFp) {
        lastModels = []
        lastAcpCatalog = null
      }
      dshAuthFp = nextAuthFp
      catalogStale = false
      catalogStaleReason = ''
      deferredCatalogRestart = false
    }
    const c = makeClient(extraEnv ? { ...baseEnv, ...extraEnv } : baseEnv, gen, command)
    client = c
    try {
      await c.start()
      // #132 Hermes sends clarify as `elicitation/create` only to a client that declares form elicitation; otherwise it
      // raises a permission card. Declared for Hermes, answered by answerElicitation.
      const result = await c.initialize(undefined, gateway
        ? { timeoutMs: m.timeouts.initializeMs, capabilities: { elicitation: { form: {} } } }
        : { timeoutMs: m.timeouts.initializeMs })
      if (disposed || gen !== generation || client !== c) throw new Error(`${m.id}: ACP client closed during initialize`)
      // #229: an installed version that negotiates another protocol version is incompatible; say so instead of
      // failing later on a frame this kernel cannot read.
      if (Number.isInteger(result.protocolVersion) && result.protocolVersion !== ACP_PROTOCOL_VERSION) {
        throw new Error(`${m.id}: 引擎握手返回 ACP 协议版本 ${result.protocolVersion}，内核只支持版本 ${ACP_PROTOCOL_VERSION}（本机引擎版本与内核不兼容）`)
      }
      // dsh's ACP plugin reports its own version (0.0.1), independently of the CLI package.
      // Ask the same native executable. Keep the handshake version if the CLI has no --version.
      let info = result.agentInfo || { name: m.id, version: 'unknown' }
      // Grok 1.0.62 omits agentInfo. Read just its version, never expose the rest of the host metadata.
      if (m.engine === GROK_ENGINE && !result.agentInfo?.version && typeof result._meta?.agentVersion === 'string') {
        const version = parseCliVersion(result._meta.agentVersion)
        if (version) info = { ...info, version }
      }
      if (m.id === 'dsh-acp' && manifest.distribution?.npx && m.command !== 'npx') {
        const version = await new Promise(resolve => {
          execCli(m.command, ['--version'], { cwd, timeout: 2500, maxBuffer: 4096, windowsHide: true },
            (error, output) => resolve(error ? '' : String(output).trim()))
        }).catch(() => '')
        if (disposed || gen !== generation || client !== c) throw new Error(`${m.id}: ACP client closed during version check`)
        if (/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)) info = { ...info, acpPluginVersion: info.version, version }
      }
      agentInfo = info
      agentCapabilities = result.agentCapabilities || {}
      if (health.state !== 'available') setHealth('unknown', '已连接引擎，首次打开会话时验证登录。', 'initialize')
      const initMeta = extractSessionModelMeta(result)
      if (initMeta.models.length) {
        lastModels = mergeModelEntries(lastModels, initMeta.models)
        publishAcpCatalog(lastModels, false)
      }
      const advertised = Boolean(agentCapabilities.mcpCapabilities?.http)
      if (advertised !== m.capabilities.http_mcp && !m.mcp.ignoreAdvertisedCapability) {
        log.warn?.(`[acp] ${m.id}: manifest declares http_mcp=${m.capabilities.http_mcp}, agent advertises ${advertised}`)
      }
      return agentInfo
    } catch (err) {
      // A process that failed to start or initialize is not reusable; the next call starts over.
      if (client === c) client = null
      try { await c.dispose?.({ timeoutMs: m.timeouts.exitGraceMs }) } catch {}
      // Self-heal corrupted `~/.npm/_npx` cache entries (where npx sees a half-unpacked dir without `.bin/` and exits 127).
      const errMsg = String(err?.message || '') + ' ' + String(err?.stderr || '')
      if (!disposed && !retriedNpx && m.command === 'npx' && (/\bcode=127\b|command not found/i.test(errMsg))) {
        const cleanCache = join(tmpdir(), `ic-npx-cache-${m.id}`)
        try { mkdirSync(cleanCache, { recursive: true }) } catch {}
        log.warn?.(`[acp] ${m.id}: npx failed with code=127 (corrupted _npx cache suspected); retrying once with clean npm_config_cache`, { cleanCache })
        return spawnClient({ npm_config_cache: cleanCache, NPM_CONFIG_CACHE: cleanCache }, true)
      }
      failHealth(err, 'initialize')
      throw err
    }
  }

  async function start() {
    if (disposed || draining) throw new Error(`${m.id}: adapter disposed`)
    if (restarting) await restarting
    if (disposed || draining) throw new Error(`${m.id}: adapter disposed`)
    // #229: the installation this instance was created for has been replaced. It never launches again; the
    // follower sends the call to the instance of the current installation (err.superseded).
    if (retiring && (!client || client.running === false)) {
      throw Object.assign(new Error(`${m.id}: 本机引擎已更新，旧版本实例不再启动进程`), { superseded: true })
    }
    // Process launch precedes the initialize reply. All callers need the negotiated MCP capabilities.
    if (starting) return starting
    if (client && client.running !== false) return agentInfo
    if (client) onClientExit(generation, new Error('ACP process is not running'))
    starting = spawnClient().finally(() => { starting = null })
    return starting
  }

  // MCP entries go out as given, or the call fails; dropping one silently would run the engine without its tools.
  function mcpServersForAgent(list) {
    const servers = (Array.isArray(list) ? list : []).map((s, i) => normalizeMcpServer(s, i))
    const needsHttp = servers.some(s => s && (s.type === 'http' || s.type === 'sse'))
    if (!needsHttp) return servers
    if (m.mcp.transport !== 'http') {
      throw Object.assign(new Error(`${m.id}: manifest mcp.transport=${m.mcp.transport}; HTTP MCP entries need the stdio proxy, which is not implemented`), { code: 'HARNESS_MCP_UNSUPPORTED' })
    }
    if (!agentCapabilities?.mcpCapabilities?.http && !m.mcp.ignoreAdvertisedCapability) {
      throw Object.assign(new Error(`${m.id}: agent does not advertise mcpCapabilities.http and the manifest does not set mcp.ignoreAdvertisedCapability`), { code: 'HARNESS_MCP_UNSUPPORTED' })
    }
    return servers
  }

  const canResume = () => m.capabilities.resumeSession && agentCapabilities?.sessionCapabilities?.resume != null
  const canLoad = () => m.capabilities.loadSession && agentCapabilities?.loadSession === true
  // #417 Both a known engine and what this process advertises. Hermes is never asked: its sessions live in a gateway shared
  // with other clients, and its profile router has none of these methods.
  const canPark = () => (SESSION_CLOSE_ENGINES.has(m.id) || sessionCloseEngines.some(name => name === m.id || name === m.engine))
    && Boolean(agentCapabilities?.sessionCapabilities?.close) && (canResume() || canLoad())

  const sessionBusy = err => /busy/i.test(`${err?.message} ${JSON.stringify(err?.data ?? '')}`)

  async function restoreRpc(method, params, retryBusy) {
    const owner = client
    for (let attempt = 0; ; attempt++) {
      if (owner !== client) throw new Error('ACP client changed during session restore')
      try {
        return await requestRpc(method, params, { timeoutMs: m.timeouts.loadMs })
      } catch (err) {
        if (!retryBusy || attempt >= m.timeouts.reattachRetries || !sessionBusy(err)) throw err
        await sleep(m.timeouts.reattachRetryMs)
      }
    }
  }

  // G13: bring back a session whose process died: resume first, then load; any history either replays is muted. Both re-send mcpServers (docs/02 §1). null → caller opens a new session.
  async function reattach(kernelId, prev, sessionParams) {
    // A turn that was running when the process died may live on in the agent's backend. A generic agent answers
    // resume with `session_busy` until it settles (evidence/k6/20261209-k6-1-g13); cancel it first, so the dead run
    // cannot keep working next to the next one. A gateway (Hermes) is never sent this cancel: the new process owns
    // none of the session's admissions, so it cannot stop the turn, and the session may belong to another client.
    // Its prompting turns are held as unconfirmed stops (onClientExit) and never reach here.
    if (gateway && prev.prompting) {
      detached.set(kernelId, prev)
      throw new Error('上一回合尚未确认停止')
    }
    if (prev.prompting) {
      try { client.notify('session/cancel', { sessionId: prev.acpSessionId }) } catch {}
      log.info?.(`[acp] ${m.id}: cancelled the turn orphaned by the restart (session ${kernelId})`)
    }
    const attempts = []
    if (canResume()) attempts.push('session/resume')
    if (canLoad()) attempts.push('session/load')
    for (const method of attempts) {
      // load replays history by spec; Hermes' resume does too (evidence/k6/20261209-k6-1-g13/frames.jsonl:16-19).
      // None of it belongs to the run being started.
      muted.add(prev.acpSessionId)
      try {
        const params = { sessionId: prev.acpSessionId, ...sessionParams }
        const result = await restoreRpc(method, params, prev.prompting)
        log.info?.(`[acp] ${m.id}: ${method} restored session ${kernelId} after ${prev.parked ? 'it was closed' : 'process restart'}`)
        return { method, result: result || {} }
      } catch (err) {
        if (err?.code === 'ACP_TIMEOUT') {
          log.error?.(`[acp] ${m.id}: ${method} timed out after ${m.timeouts.loadMs} ms for ${kernelId}`, { error: String(err?.message || err) })
          // A gateway session restored by another process may belong to another client: never cancel it blindly.
          await cleanupTimedOutClient(`${method} timed out`, gateway ? null : prev.acpSessionId, { duringOpen: true })
          detached.set(kernelId, prev)
          throw err
        }
        // A busy answer is positive evidence that a turn still runs in the gateway: keep the session as it is
        // instead of falling through to load, retiring it or replacing it with session/new.
        if (gateway && sessionBusy(err)) {
          detached.set(kernelId, prev)
          throw err
        }
        log.warn?.(`[acp] ${m.id}: ${method} failed for ${kernelId}; trying next`, { error: String(err?.message || err), data: err?.data ?? null })
      } finally {
        muted.delete(prev.acpSessionId)
      }
    }
    return null
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms))

  /** Whether the agent fetched the tools of this opened session. A removed session is closed and fails right here. */
  async function waitListed(kernelId, opened) {
    const abort = new AbortController()
    listWaits.add(abort)
    try {
      const listed = await mcpListed({ sessionId: kernelId, since: opened.since, waitMs: m.timeouts.mcpListedMs, signal: abort.signal })
      if (listed) return true
    } catch (err) {
      if (err?.revoked) {
        await retireAcpSession(opened.acpSessionId, false, opened.how !== 'new' && gateway)
        throw err
      }
      log.warn?.('[acp] mcpListed check failed', { error: String(err?.message || err) })
    } finally {
      listWaits.delete(abort)
    }
    if (disposed) throw new Error(`${m.id}: adapter disposed`)
    return false
  }

  // Prompts have their own cancellation lifecycle. Track every other RPC until its
  // reply, including model/mode changes which do not mark a session as prompting.
  async function requestRpc(method, params, options) {
    if (disposed || draining) throw new Error(`${m.id}: adapter disposed`)
    const rpc = client.request(method, params, options)
    pendingRpcs.add(rpc)
    try {
      const result = await rpc
      if (pendingRpcs.has(rpc)) activity++
      return result
    } catch (err) {
      // JSON-RPC errors are engine replies too. Local timeouts, write failures and exits are not.
      if (pendingRpcs.has(rpc) && Number.isInteger(err?.code)) activity++
      throw err
    } finally {
      pendingRpcs.delete(rpc)
      observeIdleStops()
      maybeFlushDeferredRestart()
    }
  }

  function clientBusy({ duringOpen = false, exceptTurn = null } = {}) {
    return opening > (duringOpen ? 1 : 0) || pendingRpcs.size > 0 || following.size > 0
      || [...prompts].some(turn => turn !== exceptTurn)
  }

  // Replace the process: every live session is detached (resumed on its next call), the exit of the old process
  // is ignored (generation moves on). Waits up to manifest `exitGraceMs` for clean self-exit before SIGTERM/SIGKILL.
  async function restartClient(reason) {
    const c = client
    if (!c) return
    notifyActiveCancellations()
    const gen = generation
    onClientExit(gen, new Error(reason), true)
    generation++
    let exited = false
    try { exited = (await c.dispose({ timeoutMs: m.timeouts.exitGraceMs })) !== false } catch {}
    finishProcessStops(gen, exited ? 'exited' : 'abandoned')
  }

  function currentDshEnv() {
    if (dshEnvSnapshot) return dshEnvSnapshot
    const picked = {}
    if (m.envAllowlist) for (const k of m.envAllowlist) if (process.env[k] !== undefined) picked[k] = process.env[k]
    const base = { ...picked, ...m.env, ...(env || {}) }
    const child = m.envAllowlist ? base : { ...process.env, ...base }
    const home = process.platform === 'win32'
      ? (child.USERPROFILE || child.HOME || undefined)
      : (child.HOME || undefined)
    return { env: child, ...(home ? { home } : {}) }
  }

  function currentDshAuthFp() {
    if (!isDsh) return ''
    return authFingerprintFor(manifest, currentDshEnv())
  }

  function liveAuthDrifted() {
    if (!isDsh || !client || client.running === false || !dshAuthFp) return false
    const cur = currentDshAuthFp()
    return Boolean(cur && cur !== dshAuthFp)
  }

  function liveModelOptionValues() {
    const values = []
    for (const entry of sessions.values()) {
      const modelOpt = (entry.configOptions || []).find(o => o && (o.id === 'model' || o.category === 'model'))
      for (const opt of flattenAcpConfigOptions(modelOpt?.options)) values.push(opt.value)
    }
    if (!values.length && lastModels.length) {
      for (const item of lastModels) {
        const id = typeof item === 'string' ? item : String(item?.id || item?.modelId || item?.value || '').trim()
        if (id) values.push(id)
      }
    }
    return [...new Set(values)]
  }

  function hasInFlightWork({ duringOpen = false, exceptTurn = null, allowSelfSetModel = false } = {}) {
    const livePrompting = [...sessions.values()].some(s => (s.prompting || 0) > 0)
    const busySetModel = activeSetModel > (allowSelfSetModel ? 1 : 0)
    return clientBusy({ duringOpen, exceptTurn }) || livePrompting || busySetModel
      || Boolean(starting) || Boolean(restarting) || [...stops].some(s => !s.exited)
  }

  async function restartStaleClient(reason, { allowSelfSetModel = false } = {}) {
    if (!isDsh || disposed || draining) return false
    if (!client) {
      catalogStale = false
      catalogStaleReason = ''
      deferredCatalogRestart = false
      if (restarting) await restarting
      return false
    }
    if (hasInFlightWork({ allowSelfSetModel })) {
      catalogStale = true
      catalogStaleReason = reason || catalogStaleReason || 'dsh 模型目录已更新，常驻连接待空闲后重连'
      deferredCatalogRestart = true
      return false
    }
    catalogStale = false
    catalogStaleReason = ''
    deferredCatalogRestart = false
    lastModels = []
    lastAcpCatalog = null
    const task = restartClient(reason || 'dsh model catalog changed').finally(() => {
      if (restarting === task) restarting = null
    })
    restarting = task
    await restarting
    return true
  }

  function maybeFlushDeferredRestart() {
    if (!isDsh || !deferredCatalogRestart || disposed || draining || !client || hasInFlightWork()) return
    void restartStaleClient(catalogStaleReason || 'dsh catalog changed (deferred)').catch(err => {
      log.warn?.(`[acp] ${m.id}: deferred catalog restart failed`, { error: String(err?.message || err) })
    })
  }

  async function syncCatalog(catalog) {
    if (!isDsh || disposed || draining || !catalog || typeof catalog !== 'object' || catalog.configFailed) {
      return { stale: catalogStale, restarted: false, deferred: deferredCatalogRestart }
    }
    expectedCatalog = {
      models: Array.isArray(catalog.models) ? catalog.models : [],
      authFingerprint: String(catalog.authFingerprint || '').trim(),
      stage: String(catalog.stage || '').trim(),
      localProviders: Array.isArray(catalog.localProviders) ? catalog.localProviders : [],
    }
    if (!client || client.running === false) {
      catalogStale = false
      catalogStaleReason = ''
      deferredCatalogRestart = false
      return { stale: false, restarted: false, deferred: false }
    }
    const check = detectDshCatalogMismatch({
      liveOptionValues: liveModelOptionValues(),
      liveAuthFingerprint: dshAuthFp,
      catalog: expectedCatalog,
    })
    const drifted = check.mismatch || liveAuthDrifted()
    if (!drifted) {
      catalogStale = false
      catalogStaleReason = ''
      deferredCatalogRestart = false
      return { stale: false, restarted: false, deferred: false }
    }
    catalogStale = true
    catalogStaleReason = check.missingInLive.length
      ? `dsh 模型目录新增模型（${check.missingInLive.slice(0, 2).join(', ')}），常驻连接配置已过期`
      : 'dsh 模型目录或配置已更新，常驻连接配置已过期'
    if (hasInFlightWork()) {
      deferredCatalogRestart = true
      log.info?.(`[acp] ${m.id}: catalog stale while in-flight work active; deferring reconnect`, {
        missing: check.missingInLive.length, extra: check.extraInLive.length, fpMismatch: check.fpMismatch,
      })
      return { stale: true, restarted: false, deferred: true }
    }
    const restarted = await restartStaleClient(catalogStaleReason)
    return { stale: true, restarted, deferred: deferredCatalogRestart }
  }

  // Never leak a wedged agent process after ACP_TIMEOUT: if another session is prompting on this shared process,
  // cancel only the timed-out ACP session; otherwise dispose the wedged process using `exitGraceMs`.
  async function cleanupTimedOutClient(reason, acpSessionId = null, { duringOpen = false } = {}) {
    if (acpSessionId) abandonAcpSession(acpSessionId)
    if (clientBusy({ duringOpen }) || draining) return
    await restartClient(reason)
  }

  async function newSession(sessionParams) {
    const since = monotonicNowMs()
    let result
    try {
      result = await requestRpc('session/new', sessionParams, { timeoutMs: m.timeouts.sessionNewMs })
    } catch (err) {
      failHealth(err, 'session/new')
      if (err?.code === 'ACP_TIMEOUT') {
        log.error?.(`[acp] ${m.id}: session/new timed out after ${m.timeouts.sessionNewMs} ms`)
        await cleanupTimedOutClient('session/new timed out', null, { duringOpen: true })
      }
      throw err
    }
    const acpSessionId = String(result?.sessionId || '')
    if (!acpSessionId) throw new Error('ACP session/new returned no sessionId')
    setHealth('available', `session/new 成功（${[agentInfo?.name || m.id, agentInfo?.version].filter(Boolean).join(' ')}）`, 'session/new')
    return { acpSessionId, result, how: 'new', since }
  }

  // Second control plane for permissions (G14): the agent's session mode. Applied only when the agent offers it.
  // A read-only session uses the manifest's readOnlyMode, and a mode that is not offered or cannot be set fails the
  // open (fail-closed) instead of the warn-and-continue that every other session gets.
  async function applyMode(acpSessionId, result, notes, readOnly = false) {
    const id = readOnly ? (m.readOnlyMode || modeId) : modeId
    if (!id) return
    const lockFailed = why => readOnlyLockFailed(m.id, `无法切换到 ${id} 模式（${why}）`)
    const offered = result?.modes?.availableModes
    if (Array.isArray(offered) && !offered.some(md => md?.id === id)) {
      const ids = offered.map(md => md?.id).filter(Boolean).join(', ')
      if (readOnly) throw lockFailed(`agent offers ${ids || 'no modes'}`)
      log.warn?.(`[acp] ${m.id}: mode ${id} not offered (available: ${ids}); permission policy ${policy} still answers requests`)
      notes.push(`mode ${id} not offered by the agent (available: ${ids})`)
      return
    }
    try {
      await requestRpc('session/set_mode', { sessionId: acpSessionId, modeId: id }, { timeoutMs: m.timeouts.sessionNewMs })
      log.info?.(`[acp] ${m.id}: session mode set to ${id}`, { sessionId: acpSessionId })
      notes.push(`mode set: ${id}`)
    } catch (err) {
      if (readOnly) throw lockFailed(String(err?.message || err).slice(0, 120))
      log.warn?.(`[acp] ${m.id}: session/set_mode ${id} failed; permission policy ${policy} still answers requests`, { error: String(err?.message || err) })
      notes.push(`mode ${id} could not be set: ${String(err?.message || err).slice(0, 120)}`)
    }
  }

  function abandonAcpSession(acpSessionId) {
    earlyState.delete(acpSessionId)
    if (!acpSessionId || !client) return
    try { client.notify('session/cancel', { sessionId: acpSessionId }) } catch (err) {
      log.warn?.('[acp] abandon cancel failed', { sessionId: acpSessionId, error: String(err?.message || err) })
    }
  }

  // A normal cancel keeps the session reusable. Only retire irrevocably discarded IDs.
  async function retireAcpSession(id, probe = false, cancelled = false) {
    if (!id || !client || byAcpId.has(id)) return false
    const owner = client
    if (!cancelled) abandonAcpSession(id)
    return releaseSession((method, params, options) => {
      if (client !== owner || byAcpId.has(id)) throw new Error('ACP session owner changed')
      return requestRpc(method, params, options)
    }, agentCapabilities?.sessionCapabilities, id, { probe, log })
  }

  function notifyActiveCancellations() {
    const ids = new Set([...prompts].map(turn => turn.entry.acpSessionId))
    // Only this process's own turns. A stop held from an exited process is never cancelled by a replacement.
    for (const s of stops) if (s.gen === generation && !s.exited) ids.add(s.acpId)
    for (const id of ids) abandonAcpSession(id)
  }

  async function createSession({ sessionId, cwd: sessionCwd, mcpServers = [], sessionRole = '', modelConfig = null, readOnly = false }) {
    const kernelId = String(sessionId)
    if (parking.has(kernelId)) await parking.get(kernelId)
    // A locally abandoned turn can still be running at the gateway. Keep the same
    // kernel session serial through the observation window, without blocking others.
    if (stops.size && await waitForCancellation(kernelId) === 'abandoned') throw new Error('上一回合尚未确认停止')
    if (isDsh && client && client.running !== false && (catalogStale || liveAuthDrifted())) {
      if (!hasInFlightWork()) {
        await restartStaleClient(catalogStaleReason || 'dsh 模型配置已变化，重启常驻连接以刷新模型选项')
      } else {
        catalogStale = true
        deferredCatalogRestart = true
      }
    }
    await start()
    const existing = sessions.get(kernelId)
    const prev = detached.get(kernelId)
    const role = String(sessionRole || existing?.sessionRole || prev?.sessionRole || 'chief')
    const wasLocked = Boolean(existing?.readOnly || prev?.readOnly)
    const locked = m.readOnlyLock && isReadOnlySession(role, modelConfig, wasLocked || readOnly)
    // Never upgrade in place or let a role change drop the lock of a live or detached session.
    if ((existing && !wasLocked && locked) || (wasLocked && !locked)) {
      throw readOnlyLockFailed(m.id, '已有会话的读写权限与请求不符')
    }
    // K4 shape kept as-is (G9 freezes the code as it is): a reused session answers with the kernel id, a new one
    // with the ACP id. The runtime does not read either.
    if (existing) {
      existing.sessionRole = role
      existing.usedAt = Date.now()
      return {
        sessionId: kernelId,
        acpSessionId: existing.acpSessionId,
        sessionOpened: 'reused',
        models: existing.models,
        currentModelId: existing.currentModelId,
        currentEffort: existing.currentEffort,
        contextWindow: existing.contextWindow,
      }
    }
    opening++
    try {
      const servers = mcpServersForAgent(mcpServers)
      // All open paths (including tools/list retries and process handover) use the same lock and paths.
      const workdir = sessionCwd || prev?.cwd || cwd || process.cwd()
      const sessionParams = { cwd: workdir, mcpServers: servers }
      if (locked && m.readOnlySessionMeta) {
        sessionParams._meta = expandReadOnlySessionMeta(m.readOnlySessionMeta, {
          cwd: workdir, tmpdir: childEnv(null).TMPDIR || tmpdir(),
        })
      }
      const notes = []
      const processesAtOpen = canPark() && client.descendants ? await turnCommands.baseline(client) : null
      let opened = null
      if (prev) {
        detached.delete(kernelId)
        const back = await reattach(kernelId, prev, sessionParams)
        if (back) opened = { acpSessionId: prev.acpSessionId, result: back.result, how: back.method, since: 0 }
        // This process sent nothing into a session it could not restore; a gateway gets no cancel for it.
        else await retireAcpSession(prev.acpSessionId, false, gateway)
      }
      if (!opened) opened = await newSession(sessionParams)
      // Tool-list self-check. session/new must be followed by a fresh tools/list; after resume/load an earlier
      // listing counts, because Hermes' gateway keeps the session's MCP client across `hermes acp` restarts and
      // does not list again, yet the tools work (measured: resume → no tools/list, then tools/call succeeds).
      if (mcpListed && m.mcp.verifyListed && servers.length && !(await waitListed(kernelId, opened))) {
        // Closing a new attempt can yield to another run. Check shared-client activity afterwards.
        if (opened.how === 'new') await retireAcpSession(opened.acpSessionId)
        const busy = clientBusy({ duringOpen: true })
        log.warn?.(`[acp] ${m.id}: agent listed no MCP tools for session ${kernelId} within ${m.timeouts.mcpListedMs} ms after ${opened.how}; ${busy ? 'other runs active, retrying in the same process' : 'restarting the agent'} and opening it again`)
        const failNotListed = () => {
          log.error?.(`[acp] ${m.id}: agent still listed no MCP tools for session ${kernelId}; refusing to run it without tools`)
          throw Object.assign(new Error(`${m.id}: the agent did not fetch tools/list from the session's MCP server (twice, ${m.timeouts.mcpListedMs} ms each); refusing to run without tools`), { code: 'HARNESS_MCP_NOT_LISTED' })
        }
        if (!busy) {
          await restartClient('MCP tools not listed')
          await start()
          let restored = false
          if (prev) {
            const back = await reattach(kernelId, { ...prev, prompting: false }, sessionParams)
            const again = back && { acpSessionId: prev.acpSessionId, result: back.result, how: back.method, since: 0 }
            if (again && await waitListed(kernelId, again)) {
              opened = again
              notes.push('MCP tools were not listed; agent restarted and session restored')
              restored = true
            } else {
              await retireAcpSession(prev.acpSessionId, false, gateway)
            }
          }
          if (!restored) {
            opened = await newSession(sessionParams)
            if (!(await waitListed(kernelId, opened))) {
              await retireAcpSession(opened.acpSessionId)
              failNotListed()
            }
            notes.push(prev
              ? 'MCP tools were not listed; agent restarted, session could not be restored, started a new one'
              : 'MCP tools were not listed; agent restarted and session reopened')
          }
        } else {
          if (opened.how !== 'new') await retireAcpSession(opened.acpSessionId, false, gateway)
          opened = await newSession(sessionParams)
          if (!(await waitListed(kernelId, opened))) {
            await retireAcpSession(opened.acpSessionId)
            failNotListed()
          }
          notes.push(prev
            ? 'MCP tools were not listed; reopened a new session in the same process (previous context lost)'
            : 'MCP tools were not listed; session reopened in the same process')
        }
      }
      const { acpSessionId, result } = opened
      const ownerClient = client
      try {
        await applyMode(acpSessionId, result, notes, locked)
      } catch (err) {
        if (client === ownerClient) await retireAcpSession(acpSessionId)
        throw err
      }
      if (!ownerClient || client !== ownerClient) {
        throw Object.assign(new Error(`${m.id}: ACP process exited while opening session ${kernelId}`), { code: 'ACP_EXIT' })
      }
      const modelMeta = extractSessionModelMeta(result, m.engine)
      const models = mergeModelEntries(lastModels, modelMeta.models)
      if (models.length) lastModels = models
      const early = earlyState.get(acpSessionId)
      earlyState.delete(acpSessionId)
      const entry = {
        cwd: workdir,
        models,
        currentModelId: modelMeta.currentModelId,
        currentEffort: modelMeta.currentEffort,
        contextWindow: resolveModelContextWindow(models.length ? models : lastModels, modelMeta.currentModelId),
        configOptions: modelMeta.configOptions,
        availableCommands: new Set(early?.commands || []),
        mcpServers: servers,
        sessionRole: role,
        readOnly: locked,
        catalogOwner: { profileId, generation },
        toolCalls: new Map(), // Only this live ACP session owns its pending permission data.
        openedHow: opened.how,
        acpSessionId,
        ...(prev?.acpSessionId === acpSessionId ? pinOf(prev) : {}),
        usedAt: Date.now(), // #417 opened, or the end of its last prompt
        outputBytes: 0,
        processesAtOpen, // #417 before it was opened, and before its first prompt: together they tell its commands apart
        processesAtPrompt: undefined, // null = it was prompted, but they could not be read
      }
      if (gateway) reportCatalog(modelMeta.catalogModels || modelMeta.models, modelMeta.configOptions, entry.catalogOwner)
      if (early?.configOptions) applyConfigOptions(entry, early.configOptions, { publish: false })
      if (m.engine === 'dsh' && opened.how === 'new' && !modelConfig?.model && !modelConfig?.provider) {
        const opt = entry.configOptions.find(o => o?.id === 'model' || o?.category === 'model')
        const value = dshAccountDefault(opt, hasDshApiKey)
        if (value) {
          try {
            const res = await requestRpc('session/set_config_option', {
              sessionId: acpSessionId, configId: opt.id, value,
            }, { timeoutMs: m.timeouts.sessionNewMs })
            if (Array.isArray(res?.configOptions)) applyConfigOptions(entry, res.configOptions, { publish: false })
            if (entry.currentModelId !== value) throw new Error('ModelRejected: dsh 未确认账号线路，请手动选择模型')
            notes.push('dsh 已选择本机登录的 DeepSeek 账号')
          } catch (err) {
            if (client === ownerClient) await retireAcpSession(acpSessionId)
            throw err
          }
        }
      }
      if (isDsh && opened.how !== 'new') {
        const opt = entry.configOptions.find(o => o?.id === 'model' || o?.category === 'model')
        const flatOpts = flattenAcpConfigOptions(opt?.options)
        const currentVal = String(entry.currentModelId || '').trim()
        if (opt && flatOpts.length > 0 && currentVal && !flatOpts.some(o => o.value === currentVal)) {
          const reqRaw = String(modelConfig?.model || '').trim()
          const reqProv = reqRaw.startsWith('[') ? '' : String(modelConfig?.provider || '').trim()
          const reqTarget = reqRaw ? resolveModelTarget({ provider: reqProv, model: reqRaw }, { choices: flatOpts }) : null
          const callerSwitchingToValid = Boolean(reqRaw && matchConfigOptionModelValue(opt, reqRaw, reqTarget).matched)
          if (!callerSwitchingToValid) {
            const fallbackValue = pickDshFallbackModel(opt, hasDshApiKey)
            if (fallbackValue) {
              try {
                const res = await requestRpc('session/set_config_option', {
                  sessionId: acpSessionId, configId: opt.id, value: fallbackValue,
                }, { timeoutMs: m.timeouts.sessionNewMs })
                if (Array.isArray(res?.configOptions)) applyConfigOptions(entry, res.configOptions, { publish: false })
                else {
                  entry.currentModelId = fallbackValue
                  entry.contextWindow = resolveModelContextWindow(entry.models?.length ? entry.models : lastModels, fallbackValue)
                }
                notes.push(`旧会话模型 ${currentVal} 已从新配置移除，已自动切回可用模型 ${entry.currentModelId || fallbackValue}`)
              } catch (fallbackErr) {
                log.warn?.(`[acp] ${m.id}: conservative resume model fallback failed for ${kernelId}`, {
                  removedModel: currentVal, fallbackValue, error: String(fallbackErr?.message || fallbackErr),
                })
                notes.push(`旧会话记录的模型 ${currentVal} 已从新配置移除，且自动切回可用模型失败，请手动切换可用模型或新建会话`)
              }
            } else {
              notes.push(`旧会话记录的模型 ${currentVal} 已从新配置移除，请手动切换可用模型或新建会话`)
            }
          }
        } else if (prev?.currentModelId && !opt && expectedCatalog?.models?.length
          && !catalogContainsModel(expectedCatalog.models, { rawModel: prev.currentModelId, model: prev.currentModelId })) {
          notes.push(`旧会话模型 ${prev.currentModelId} 已从最新目录移除，若续聊失败请手动切换可用模型或新建会话`)
        }
      } else if (isDsh && prev && opened.how === 'new' && prev.currentModelId) {
        notes.push(`旧会话（原模型 ${prev.currentModelId}）无法按原配置恢复，已自动新建会话以应用最新模型目录`)
      }
      if (!gateway && entry.models.length && (modelMeta.models.length || early?.configOptions)) {
        publishAcpCatalog(entry.models, true)
      }
      sessions.set(kernelId, entry)
      activity++
      byAcpId.set(acpSessionId, kernelId)
      if (prev) {
        // #229: a session handed over from the instance of an earlier installation says which versions.
        const movedTo = typeof prev.handoverTo === 'function' ? String(prev.handoverTo() || '') : ''
        const why = prev.handover ? `本机引擎已更新（${prev.handover}${movedTo ? ` → ${movedTo}` : ''}）` : prev.parked ? '引擎会话此前已关闭以释放内存' : 'harness restarted'
        emitFor(acpSessionId, { type: 'status', phase: 'working', message: acpSessionId === prev.acpSessionId ? `${why}; session restored` : `${why}; previous session could not be restored, started a new one` })
      }
      for (const message of notes) emitFor(acpSessionId, { type: 'status', phase: 'working', message })
      return {
        sessionId: acpSessionId,
        acpSessionId,
        sessionOpened: opened.how,
        ...(prev?.parked && opened.how === 'new' ? { contextLost: true } : {}),
        models: entry.models,
        currentModelId: entry.currentModelId,
        currentEffort: entry.currentEffort,
        contextWindow: entry.contextWindow,
      }
    } catch (err) {
      // #58: a session that could not be opened (MCP refused, tools never listed, auth, exit) is what the user must
      // see in get-state.harnesses, not the earlier session/new success of a half-opened attempt. A session removed
      // while it was opening says nothing about the harness.
      if (!err?.revoked) failHealth(err, 'session/new')
      throw err
    } finally {
      opening--
      observeIdleStops()
      maybeFlushDeferredRestart()
    }
  }

  async function ensureLiveSessionEntry(sessionId, { modelConfig = null } = {}) {
    await start()
    const kernelId = String(sessionId)
    let entry = sessions.get(kernelId)
    if (!entry) {
      const det = detached.get(kernelId)
      if (!det) throw new Error(`ACP session not created: ${sessionId}`)
      await createSession({
        sessionId: kernelId,
        cwd: det.cwd,
        mcpServers: det.mcpServers || [],
        sessionRole: det.sessionRole || 'chief',
        ...(modelConfig ? { modelConfig } : {}),
      })
      entry = sessions.get(kernelId)
      if (!entry) throw new Error(`ACP session not created: ${sessionId}`)
    }
    return entry
  }

  function cancellationGuard(sessionId) {
    const id = String(sessionId)
    if (!epochs.has(id)) epochs.set(id, Symbol())
    const epoch = epochs.get(id)
    return entry => draining || disposed || epochs.get(id) !== epoch || sessions.get(id) !== entry || sessionStops(id).length > 0
  }

  async function finishStop(stop, outcome) {
    if (!stop || !stops.has(stop) || stop.cleaning) return
    if (outcome === 'abandoned') {
      // Both graces passed without the original reply. It may still come. A Hermes gateway turn can also outlive this
      // process, so until then the user may acknowledge it (#130). Any other agent keeps the #114/#116 behavior: the
      // stop waits for the reply, the process exit or the idle recycle, and is not offered for acknowledgement.
      if (gateway) {
        stop.unconfirmed = true
        stop.reason ||= 'cancel-unanswered'
      }
      return stop.settled.resolve(outcome)
    }
    clearTimeout(stop.observer)
    // Claim the old wire ID before calling the transport. Duplicate replies and
    // client exits must not complete this stop while retirement is still pending.
    if (outcome === 'replied' && stop.gen === generation && (stop.expired || stop.discarded)) {
      stop.cleaning = true
      try {
        await retireAcpSession(stop.acpId, stop.deleteProbe, true)
      } catch (err) {
        log.warn?.('[acp] stop cleanup failed', { code: err?.code })
      }
    }
    stops.delete(stop)
    stopChanged(stop)
    maybeFlushDeferredRestart()
    stop.settled.resolve(outcome)
    stop.confirmed.resolve(outcome)
  }

  function stopChanged(stop) {
    recordChanged(stop.kernelId, stop.acpId)
  }

  // False when a listener could not persist the change (it returned false or threw).
  function recordChanged(kernelId, acpSessionId) {
    let persisted = true
    for (const fn of stopListeners) {
      try {
        if (fn({ sessionId: kernelId, acpSessionId }) === false) persisted = false
      } catch (err) {
        persisted = false
        log.warn?.('[acp] stop listener failed', { error: String(err?.message || err) })
      }
    }
    return persisted
  }

  function finishProcessStops(gen, outcome) {
    for (const stop of stops) {
      if (stop.gen !== gen || stop.exited || stop.cleaning) continue
      if (gateway && outcome === 'exited') holdGatewayStop(stop, 'process-exited')
      else finishStop(stop, outcome)
    }
  }

  // G13: Hermes owns the turn in its gateway, not in the `hermes acp` process. Once that process is gone the
  // original prompt can never answer, and nothing else on the wire proves the turn ended: session/resume and
  // session/load mount the session even while its turn is running or queued (Hermes v1.0.4 reports no
  // running/pending state in the reply), and session/cancel from another process reaches only that process's own
  // admissions. So the stop stays unconfirmed until the original reply arrives or the user acknowledges it
  // (acknowledgeStop). No probe, cancel or resume is sent on its behalf.
  function holdGatewayStop(stop, reason) {
    stop.exited = true
    stop.unconfirmed = true
    stop.reason = reason
    clearTimeout(stop.observer)
    stop.settled.resolve('abandoned')
  }

  function sessionStops(sessionId) {
    return [...stops].filter(s => s.kernelId === String(sessionId))
  }

  async function waitForCancellation(sessionId) {
    const outcomes = await Promise.all(sessionStops(sessionId).map(s => {
      // The second grace may already have resolved settled as abandoned.
      if (s.cleaning) return s.confirmed.promise
      return s.settled.promise
    }))
    if (outcomes.includes('abandoned')) return 'abandoned'
    if (outcomes.includes('acknowledged')) return 'acknowledged'
    return outcomes.includes('exited') ? 'exited' : 'replied'
  }

  // The user's explicit statement that the turns behind this kernel session's unconfirmed stops have ended. Only
  // stops that can no longer be confirmed by waiting qualify (process exited, restored from a previous kernel, or
  // both cancel graces passed); one still inside its grace keeps waiting for the original reply. Nothing is sent to
  // the engine and nothing is closed or deleted there: the session may still be in use. A reply arriving later
  // finds no stop and produces no second result.
  function acknowledgeStop(sessionId, { acpSessionId = '' } = {}) {
    const kernelId = String(sessionId)
    const held = sessionStops(kernelId).filter(s => s.unconfirmed && !s.cleaning && (!acpSessionId || s.acpId === acpSessionId))
    for (const stop of held) finishStop(stop, 'acknowledged')
    // The next run restores context through session/resume, now that the turn is known to have ended. A stop
    // restored from a previous kernel was discarded with that kernel and opens a new session instead.
    const resumable = held.findLast(s => s.exited && !s.discarded)
    if (resumable && !sessionStops(kernelId).length && !sessions.has(kernelId)) {
      const prev = detached.get(kernelId)
      const entry = resumable.entry || {}
      detached.set(kernelId, prev?.acpSessionId === resumable.acpId
        ? { ...prev, prompting: false }
        : {
            acpSessionId: resumable.acpId, cwd: entry.cwd, mcpServers: entry.mcpServers || [],
            sessionRole: entry.sessionRole || 'chief', prompting: false, ...pinOf(entry), ...(entry.readOnly ? { readOnly: true } : {}),
          })
    }
    return { acknowledged: held.length, pending: sessionStops(kernelId).length }
  }

  // Unconfirmed stops of a kernel session, for the operator: why, since when, which engine session to check.
  function heldStops(sessionId) {
    return sessionStops(sessionId).filter(s => s.unconfirmed)
      .map(({ acpId, reason, since }) => ({ acpSessionId: acpId, reason: reason || 'cancel-unanswered', since }))
  }

  // #414 What already runs below the engine when a turn begins is not the turn's. Read before its prompt goes out, and
  // after the previous turn's commands are gone; the shared process must not be recycled meanwhile.
  async function processesBeforeTurn(kernelId) {
    const reading = {}
    following.add(reading)
    try {
      await turnCommands.pending(kernelId)
      return client?.descendants ? await turnCommands.baseline(client) : null
    } finally {
      following.delete(reading)
    }
  }

  // Claude Code answers the end of a background command with a turn of its own, and ending that command with the stopped
  // card is such an end. Nobody asked for this turn, and it could go on working in the worktree: it is cancelled as soon
  // as it shows, once per second at most while its output runs out. The next prompt lifts this.
  function cancelOwnTurn(entry) {
    const { reclaimed } = entry
    const now = Date.now()
    if (now < (reclaimed.quietUntil || 0)) return
    reclaimed.quietUntil = now + 1000
    log.info?.('[acp] the engine went on by itself after its commands were ended; cancelling', { harness: m.id, acpSessionId: entry.acpSessionId })
    abandonAcpSession(entry.acpSessionId)
  }

  function releasePrompt(turn, outcome) {
    if (!prompts.delete(turn)) {
      // A transport without abandonPrompt can still settle its original promise later.
      if (outcome === 'replied') finishStop(turn.stop, outcome)
      return
    }
    clearTimeout(turn.timer)
    if (outcome === 'replied' || outcome === 'unverified') activity++
    // #130 round 8: answered, but not with a terminal answer (terminalAnswer): the gateway turn may still run or queue,
    // and no other reply follows on this request. Held like a turn given up locally, under its own reason.
    if (outcome === 'unverified') {
      if (!turn.stop && turn.kernelId) turn.stop = trackStop(turn.kernelId, turn.entry)
      if (turn.stop) holdGatewayStop(turn.stop, 'reply-unverified')
      outcome = 'abandoned'
    }
    // #130: a Hermes turn given up here without its own reply (a local timeout such as /compact past compactMs or an
    // internal /model, a failed write, the process going away) may still run in the gateway. It becomes an unconfirmed
    // stop, on record, before its in-flight record goes and before any timeout cleanup recycles the process; only the
    // original reply or the user's acknowledgement releases it, never a later resume.
    if (gateway && outcome !== 'replied' && !turn.stop && turn.kernelId) {
      turn.stop = trackStop(turn.kernelId, turn.entry)
      holdGatewayStop(turn.stop, 'prompt-abandoned')
    }
    if (gatewayTurns.delete(turn)) recordChanged(turn.kernelId, turn.entry.acpSessionId)
    if (outcome !== 'exiting') finishStop(turn.stop, outcome)
    if (outcome !== 'exiting') {
      observeIdleStops()
      maybeFlushDeferredRestart()
    }
  }

  // Keep watching the wire after the caller has stopped waiting. A late reply cancels the
  // second timer and must never be delivered to a replacement session.
  async function requestPrompt(entry, text, opts) {
    if (disposed || draining) throw new Error(`${m.id}: adapter disposed`)
    const abort = Promise.withResolvers()
    const turn = { entry, kernelId: byAcpId.get(entry.acpSessionId), request: null, reject: abort.reject, timer: null,
      local: gateway && HERMES_LOCAL_COMMAND.test(String(text).trim()) }
    // #130: on record before the frame is written, so a kernel killed right after sending still knows the turn.
    // Fail closed: a turn that could not be put on record is not sent at all.
    if (gateway && turn.kernelId) {
      gatewayTurns.add(turn)
      if (!recordChanged(turn.kernelId, entry.acpSessionId)) {
        gatewayTurns.delete(turn)
        recordChanged(turn.kernelId, entry.acpSessionId)
        throw new Error('无法记录在飞回合（写入数据库失败或与登记的引擎会话不一致），未发送请求')
      }
    }
    let request
    try {
      request = turn.request = Promise.resolve(client.request('session/prompt', {
        sessionId: entry.acpSessionId, prompt: [{ type: 'text', text: String(text) }],
      }, opts))
    } catch (err) {
      // Nothing went out.
      if (gatewayTurns.delete(turn)) recordChanged(turn.kernelId, entry.acpSessionId)
      throw err
    }
    prompts.add(turn)
    request.then(
      result => releasePrompt(turn, terminalAnswer({ result }) ? 'replied' : 'unverified'),
      err => releasePrompt(turn, !Number.isInteger(err?.code) ? 'abandoned' : terminalAnswer({ error: err }, turn.local) ? 'replied' : 'unverified'),
    )
    entry.prompting = (entry.prompting || 0) + 1
    try {
      const result = await Promise.race([request, abort.promise])
      // #130 round 8: nor is it a completed turn for the caller (prompt, compact, an internal /model): no end_turn is
      // made up for it, and nothing that follows it (a readback, the next step) goes out.
      if (!terminalAnswer({ result })) {
        throw new Error('Hermes 的 session/prompt 回包没有有效的 stopReason，不能证明原回合已结束；该回合已转为未确认停止')
      }
      return result
    } finally {
      entry.prompting--
      entry.usedAt = Date.now()
      if (!entry.prompting) entry.toolCalls.clear()
      maybeFlushDeferredRestart()
    }
  }

  // #339 One prompt from start to finish on an engine that also starts turns by itself (manifest `agentTurns`; any other
  // engine is a plain requestPrompt). Two additions:
  //   • refused with turn.agent_busy: nothing was started, so the same prompt is sent again when the running turn ends
  //     or after a growing wait, until busyMaxMs. A timeout of the prompt's own (a compaction) covers all attempts
  //     together. Past either bound nothing more is sent and the engine's rejection is the result;
  //   • answered end_turn (`follow`): the call returns only when no agent-started turn is left. The caller's run stays
  //     open meanwhile, so that turn's output lands in the same reply and new messages queue instead of being refused.
  // cancel, discard, dispose and shutdown end either wait at once.
  async function runTurn(entry, text, opts, { cancelled, follow }) {
    if (!m.agentTurns) return requestPrompt(entry, text, opts)
    const kernelId = byAcpId.get(entry.acpSessionId)
    const { busyRetryMs, busyMaxMs } = m.agentTurns
    const startedAt = performance.now()
    const timeoutAt = opts?.timeoutMs ? startedAt + opts.timeoutMs : Infinity
    const giveUpAt = Math.min(startedAt + busyMaxMs, timeoutAt)
    const aborted = () => Boolean(entry.exitError) || cancelled(entry)
    const sleep = ms => waitRetryBackoff(kernelId, ms, aborted)
    const where = { harness: m.id, sessionId: kernelId, acpSessionId: entry.acpSessionId }
    try {
      for (let attempt = 0; ; attempt++) {
        const watch = entry.agentTurn = createAgentTurnWatch(m.agentTurns)
        const stopped = stoppedWork(entry)
        entry.stoppedBackground = null
        entry.stoppedTurn = stopped?.over ? null : stopped
        const held = entry.withheld = entry.stoppedTurn ? { over: !stopped.running, frames: [], dropped: 0 } : null
        const budget = attempt && opts?.timeoutMs ? { timeoutMs: Math.max(1, Math.floor(timeoutAt - performance.now())) } : null
        // In the reply's own call stack: the frames behind it in the same chunk are already handled by what it decided.
        const onReply = frame => {
          entry.withheld = null
          const taken = isTurnReply(text, frame)
          if (stopped && isAgentBusyRejection(frame.error)) {
            stopped.busy()
            entry.stoppedTurn = stopped
          } else if (held) {
            if (taken) entry.stoppedTurn = null
            const updates = held.dropped + held.frames.length
            if (taken && held.over) {
              for (const update of held.frames) takeUpdate(entry, kernelId, entry.acpSessionId, update)
            } else if (updates) {
              log.warn?.(`[acp] ${m.id}: output that may belong to a stopped turn was dropped`, { ...where, updates })
              if (!aborted()) emitFor(entry.acpSessionId, { type: 'status', phase: 'working', message: '无法确认部分输出是否属于已停止的回合，已丢弃；如回复不完整，请重新发送' })
            }
            const tasksLeft = stopped.passed({ blocked: !held.over, taken })
            if (taken && tasksLeft) entry.stoppedBackground = stopped // from the next frame on, not for those just shown
          }
          watch.answered({ refused: Boolean(frame.error) })
        }
        let result
        try {
          result = await requestPrompt(entry, text, { ...opts, ...budget, onReply })
        } catch (err) {
          if (!isAgentBusyRejection(err)) throw err
          following.add(entry)
          watch.answered({ refused: true })
          emitFor(entry.acpSessionId, { type: 'prompt.refused' })
          const left = giveUpAt - performance.now()
          if (left >= 1) {
            if (!attempt) {
              log.info?.(`[acp] ${m.id}: prompt refused, the engine is running a turn of its own; waiting to resend`, where)
              emitFor(entry.acpSessionId, { type: 'status', phase: 'working', message: '引擎会话仍有未结束的回合，等待空闲后自动重发' })
            }
            await sleep(Math.min(busyRetryMs * 2 ** Math.min(attempt, 3), left))
            if (entry.exitError) throw entry.exitError
            if (cancelled(entry)) {
              entry.stoppedTurn ||= watch
              return { stopReason: 'cancelled', usage: null }
            }
            if (giveUpAt - performance.now() >= 1) continue
          }
          log.warn?.(`[acp] ${m.id}: session still busy with a turn of its own; giving up`, { ...where, attempts: attempt + 1 })
          throw err
        }
        watch.answered()
        if (!follow || (result?.stopReason && result.stopReason !== 'end_turn')) return result
        if (stoppedWork(entry)) { // whatever follows is dropped, so there is nothing to wait for
          if (entry.stoppedBackground && watch.backgroundTasks) {
            emitFor(entry.acpSessionId, { type: 'status', phase: 'working', message: `已停止的后台任务还没有结束，本轮留下的 ${watch.backgroundTasks} 个后台任务无法与它区分，后续结果不会显示` })
          }
          return result
        }
        following.add(entry)
        if (watch.backgroundTasks) {
          emitFor(entry.acpSessionId, { type: 'status', phase: 'working', message: `引擎还有 ${watch.backgroundTasks} 个后台任务未结束，等待其完成通知（可随时停止）` })
        }
        const outcome = await watch.settled({ sleep, aborted })
        if (watch.updates) {
          log[outcome === 'max' ? 'warn' : 'info']?.(`[acp] ${m.id}: followed a turn the engine started after end_turn (${outcome})`, { ...where, updates: watch.updates, ms: watch.elapsedMs })
        }
        if (outcome !== 'aborted') return result
        if (entry.exitError) {
          // The answered turn was complete; only a turn cut off by the exit is a failure.
          if (watch.updates) throw entry.exitError
          return result
        }
        entry.stoppedTurn = watch
        return { ...result, stopReason: 'cancelled' }
      }
    } finally {
      if (entry.withheld) { // given up without a reply: the stopped work stays isolated
        entry.stoppedTurn.passed({ blocked: !entry.withheld.over, taken: false })
        entry.withheld = null
      }
      entry.agentTurn = null
      if (following.delete(entry)) {
        if (!entry.prompting) entry.toolCalls.clear()
        observeIdleStops()
        maybeFlushDeferredRestart()
      }
    }
  }

  // One compaction command, start to finish. #362: Kimi answers it at once and compacts in the background, so its reply
  // proves nothing. The call returns when Kimi says how it ended, within the same compactMs. A reply that announces no
  // background work is the result as it stands, as for every other engine.
  async function runCompaction(entry, body, cancelled) {
    const timeoutMs = m.timeouts.compactMs
    if (m.engine !== 'kimi') return runTurn(entry, body, { timeoutMs }, { cancelled, follow: false })
    const kernelId = byAcpId.get(entry.acpSessionId)
    const timeoutAt = performance.now() + timeoutMs
    const aborted = () => Boolean(entry.exitError) || cancelled(entry)
    const watch = entry.compaction = createCompactionWatch()
    following.add(watch) // before the reply: the process must not be recycled under the compaction that starts there
    try {
      const result = await runTurn(entry, body, { timeoutMs }, { cancelled, follow: false })
      if (result?.stopReason && result.stopReason !== 'end_turn') return result
      while (watch.pending && !aborted()) {
        const left = timeoutAt - performance.now()
        if (left <= 0) throw Object.assign(new Error(`ACP compaction not finished after ${timeoutMs}ms`), { code: 'ACP_TIMEOUT' })
        await waitRetryBackoff(kernelId, left, aborted)
      }
      if (watch.outcome && !watch.outcome.ok) throw new Error(watch.outcome.text)
      if (!watch.pending) return result
      if (entry.exitError) throw entry.exitError
      return { ...result, stopReason: 'cancelled' }
    } finally {
      if (entry.compaction === watch) entry.compaction = null
      following.delete(watch)
      observeIdleStops()
      maybeFlushDeferredRestart()
    }
  }

  function expirePrompt(turn) {
    const { entry, kernelId } = turn
    if (turn.stop) turn.stop.expired = true
    if (sessions.get(kernelId) === entry) {
      sessions.delete(kernelId)
      byAcpId.delete(entry.acpSessionId)
    }
    turn.reject(new Error('cancelled by user (ACP cancel grace expired)'))
  }

  // An abandoned prompt can outlive another session's RPC. Start a fresh quiet
  // window once the shared client is idle, and recheck activity before recycling it.
  function observeIdleStops(retry = null) {
    if (!stops.size || draining || disposed || !client || clientBusy()) return
    for (const stop of stops) {
      if (!stop.graceMs || stop.gen !== generation || stop.exited || stop.cleaning) continue
      if (stop.observer && stop !== retry) continue
      clearTimeout(stop.observer)
      const observed = activity
      stop.observer = setTimeout(() => {
        stop.observer = null
        if (!stops.has(stop) || draining || disposed || stop.gen !== generation || clientBusy()) return
        if (activity !== observed) return observeIdleStops()
        void restartClient('abandoned session/cancel unresponsive')
      }, stop.graceMs)
      stop.observer.unref?.()
    }
  }

  function trackStop(kernelId, entry) {
    const stop = { kernelId, acpId: entry.acpSessionId, entry, gen: generation, since: Date.now(), settled: Promise.withResolvers(), confirmed: Promise.withResolvers() }
    stops.add(stop)
    stopChanged(stop)
    return stop
  }

  function armCancel(turn, graceMs) {
    if (turn.stop || draining) return
    client?.disarmPromptTimeout?.(turn.request)
    const { entry } = turn
    const id = entry.acpSessionId
    const stop = turn.stop = trackStop(turn.kernelId, entry)
    turn.timer = setTimeout(() => {
      expirePrompt(turn)
      // Only a second full grace with no response or other activity suggests a wedged
      // process. Never cut another turn or a session/new or resume in progress.
      const observed = activity
      turn.timer = setTimeout(() => {
        if (draining || !prompts.has(turn)) return
        if (activity === observed && !clientBusy({ exceptTurn: turn })) {
          void restartClient('session/cancel unresponsive')
          return
        }
        stop.graceMs = graceMs
        releasePrompt(turn, 'abandoned')
        abandonAcpSession(id)
        // The late reply settles the stop only as a terminal answer (#130 round 8); a Hermes reply that is not one
        // ends the request but leaves the stop unconfirmed.
        client?.abandonPrompt?.(id, frame => {
          if (generation === stop.gen) activity++
          if (terminalAnswer(frame, turn.local)) finishStop(stop, 'replied')
        })
      }, graceMs)
    }, graceMs)
  }

  function cancelActivePrompts() {
    if (draining) return draining
    // One shared deadline per adapter, even if a caller previously used a longer
    // grace or a locally abandoned prompt is still awaiting its wire response.
    const deadline = Promise.withResolvers()
    for (const stop of stops) clearTimeout(stop.observer)
    // A gateway turn needs an identity even when shutdown was its first cancel.
    if (gateway) for (const turn of prompts) turn.stop ??= trackStop(turn.kernelId, turn.entry)
    const timer = setTimeout(() => {
      for (const turn of prompts) {
        expirePrompt(turn)
        releasePrompt(turn, 'abandoned')
        client?.abandonPrompt?.(turn.entry.acpSessionId)
      }
      deadline.resolve()
    }, m.timeouts.cancelMs)
    // A stop held from an exited process has no reply to wait for (holdGatewayStop).
    const replies = Promise.allSettled([
      ...[...prompts].map(turn => turn.request),
      ...[...stops].filter(stop => !stop.exited).map(stop => stop.confirmed.promise),
    ])
    draining = Promise.race([replies, deadline.promise]).then(() => clearTimeout(timer))
    for (const turn of prompts) {
      clearTimeout(turn.timer)
      client?.disarmPromptTimeout?.(turn.request)
    }
    notifyActiveCancellations()
    wakeRetryWaiters()
    return draining
  }

  async function runInternalSlashPrompt(entry, text) {
    const cap = { text: [], configUpdated: false, currentModelId: '', currentEffort: '' }
    internalCaptures.set(entry.acpSessionId, cap)
    try {
      const result = await requestPrompt(entry, text, { timeoutMs: m.timeouts.sessionNewMs })
      if (result?.stopReason === 'cancelled') {
        throw Object.assign(new Error('ACP model selection cancelled'), { stopReason: result.stopReason })
      }
      return {
        replyText: cap.text.join('').trim(),
        configUpdated: cap.configUpdated,
        currentModelId: cap.currentModelId,
        currentEffort: cap.currentEffort,
      }
    } finally {
      if (internalCaptures.get(entry.acpSessionId) === cap) {
        internalCaptures.delete(entry.acpSessionId)
      }
    }
  }

  // #132 Hermes' own model picker (setModel). The reply is the session's option list read back after the pick; a pick
  // Hermes holds for the next turn, or one a guard refused, leaves the old model there. Text Hermes sends meanwhile
  // (the deferred-pick notice) is captured like an internal slash reply, never shown as run output. A Hermes without
  // this picker answers unsupported → null, and the caller uses /model instead.
  async function pickHermesModel(entry, modelOpt, value) {
    const cap = { text: [], configUpdated: false, currentModelId: '', currentEffort: '' }
    internalCaptures.set(entry.acpSessionId, cap)
    try {
      const res = await requestRpc(
        'session/set_config_option',
        { sessionId: entry.acpSessionId, configId: modelOpt.id, value },
        { timeoutMs: m.timeouts.sessionNewMs },
      )
      const options = Array.isArray(res?.configOptions) ? res.configOptions : null
      if (options) applyConfigOptions(entry, options)
      const current = options?.find(o => o && (o.id === 'model' || o.category === 'model'))?.currentValue
      return {
        replyText: cap.text.join('').trim(),
        configUpdated: Boolean(current) || cap.configUpdated,
        currentModelId: current ? String(current) : cap.currentModelId,
      }
    } catch (err) {
      if (err?.code === -32601 || /(?:unknown|unsupported) method|method not found|set_config_option.*unsupported/i.test(String(err?.message || ''))) return null
      throw err
    } finally {
      if (internalCaptures.get(entry.acpSessionId) === cap) internalCaptures.delete(entry.acpSessionId)
    }
  }

  function matchConfigOptionModelValue(modelOpt, rawModel, target) {
    const flat = flattenAcpConfigOptions(modelOpt?.options)
    const exact = flat.find(o => o.value === rawModel || o.value === target.displayId)
    if (exact) return { value: exact.value, matched: true, flat }
    const lowerRaw = String(rawModel || '').toLowerCase()
    const lowerModel = String(target.model || '').toLowerCase()
    const ciExact = flat.find(o => o.value.toLowerCase() === lowerRaw || o.value.toLowerCase() === lowerModel)
    if (ciExact) return { value: ciExact.value, matched: true, flat }
    // Strip trailing bracketed effort/context suffix (e.g. codex-acp `gpt-6.2-sol[low]` -> `gpt-6.2-sol`).
    const strippedModel = String(target.model || '').replace(/\[[^\]]+\]$/, '').trim()
    if (strippedModel && strippedModel !== target.model) {
      const strippedHit = flat.find(o => o.value === strippedModel || o.value.toLowerCase() === strippedModel.toLowerCase())
      if (strippedHit) return { value: strippedHit.value, matched: true, flat }
    }
    for (const o of flat) {
      if (o.value.startsWith('[') && o.value.endsWith(']')) {
        try {
          const tuple = JSON.parse(o.value)
          if (Array.isArray(tuple) && tuple.length >= 2) {
            const prov = String(tuple[0] || '').trim()
            const mod = String(tuple[tuple.length - 1] || '').trim()
            if (target.provider && prov === target.provider && mod === target.model) return { value: o.value, matched: true, flat }
            if (!target.provider && mod === target.model) return { value: o.value, matched: true, flat }
          }
        } catch {}
      }
      if (modelMatchesTarget(o.value, target, { choices: flat })) return { value: o.value, matched: true, flat }
    }
    const byName = flat.filter(o => o.name && o.name.toLowerCase() === lowerModel)
    if (byName.length === 1) return { value: byName[0].value, matched: true, flat }
    // Family alias resolution (e.g. claude-acp returns option values `default`/`opus`/`fable`/`sonnet`/`haiku`
    // while claude CLI init discovery returns full model IDs like `claude-sonnet-5-5[1M]`).
    // Never alias JSON-tuple IDs (e.g. dsh `["provider","vendor/opus-5-5"]`) across unrelated tuple options.
    if (!String(rawModel || '').startsWith('[')) {
      const wants1m = /\[1m\]|\b1m\b/i.test(lowerRaw)
      for (const family of ['opus', 'sonnet', 'haiku', 'fable']) {
        if (!lowerModel.includes(family)) continue
        const familyHits = flat.filter(o => {
          const v = o.value.toLowerCase()
          const n = String(o.name || '').toLowerCase()
          return v === family || v.includes(family) || n.includes(family)
        })
        if (familyHits.length === 1) return { value: familyHits[0].value, matched: true, flat }
        if (familyHits.length > 1) {
          const with1m = familyHits.find(o => /\[1m\]|\b1m\b/i.test(`${o.value} ${o.name || ''}`))
          const without1m = familyHits.find(o => !/\[1m\]|\b1m\b/i.test(`${o.value} ${o.name || ''}`))
          if (wants1m && with1m) return { value: with1m.value, matched: true, flat }
          if (!wants1m && without1m) return { value: without1m.value, matched: true, flat }
          return { value: familyHits[0].value, matched: true, flat }
        }
      }
    }
    return { value: rawModel || target.displayId, matched: false, flat }
  }

  function resolveConfigOptionModelValue(modelOpt, rawModel, target) {
    return matchConfigOptionModelValue(modelOpt, rawModel, target).value
  }

  // #482 Set after model and effort: picking a model rebuilds the option list, and codex-acp takes a tier the new model
  // does not have without an error, dropping the one that was on. So nothing goes out for an option that is not listed.
  // As with effort (#132), only what the session reads back afterwards counts.
  async function applySpeedMode(entry, mode) {
    const before = judgeSpeed(mode, readSessionSpeed(m.engine, entry.configOptions))
    if (before.status !== 'pending') return before
    const enable = mode !== 'off'
    try {
      for (const tier of enable ? [mode] : SPEED_TIERS) {
        const option = readSpeedOptions(entry.configOptions)[tier]
        if (!option || (!enable && option.on === false)) continue
        const updates = entry.configUpdates || 0
        const res = await requestRpc(
          'session/set_config_option',
          {
            sessionId: entry.acpSessionId,
            configId: option.id,
            // The ACP schema refuses a boolean value without its type.
            ...(option.type === 'boolean' ? { type: 'boolean', value: enable } : { value: enable ? 'on' : 'off' }),
          },
          { timeoutMs: m.timeouts.sessionNewMs },
        )
        if (Array.isArray(res?.configOptions)) applyConfigOptions(entry, res.configOptions)
        else if ((entry.configUpdates || 0) === updates) {
          // Neither a list nor an update: the value from before the call must not stand in for the answer.
          entry.configOptions = entry.configOptions.map(o => (o?.id === option.id ? { ...o, currentValue: undefined } : o))
        }
      }
    } catch (err) {
      if (err?.code === 'ACP_TIMEOUT') await cleanupTimedOutClient('setConfigOption timed out', entry.acpSessionId)
      const unsupported = err?.code === -32601 || /unknown method|method not found|unsupported/i.test(String(err?.message || ''))
      return {
        status: unsupported ? 'unsupported' : 'rejected',
        tier: before.tier,
        reason: speedFailure(mode, unsupported
          ? `${m.id} 不支持切换速度档`
          : `设置失败：${String(err?.data?.details || err?.message || err).slice(0, 200)}`),
      }
    }
    const after = judgeSpeed(mode, readSessionSpeed(m.engine, entry.configOptions))
    return after.status === 'applied' ? after : { status: 'rejected', tier: after.tier, reason: speedMismatch(mode, after.tier) }
  }

  async function setModel(sessionId, { provider = '', model = '', effort = '', speedMode = '' } = {}) {
    const guard = cancellationGuard(sessionId)
    const kernelId = String(sessionId)
    const epochBefore = epochs.get(kernelId)
    const stopped = { ok: false, rejected: true, reason: 'ACP model selection cancelled' }
    const requested = String(model || '').trim()
    const preCleanProvider = requested.startsWith('[') ? '' : String(provider || '').trim()
    activeSetModel++
    try {
      let entry = await ensureLiveSessionEntry(sessionId, {
        modelConfig: requested || preCleanProvider ? { provider: preCleanProvider, model: requested } : null,
      })
      // One change may span multiple RPCs. A normal reply racing cancel must not start the next one.
      const cancelled = () => guard(entry)
      const cancelledDuringReconnect = () => draining || disposed || epochs.get(kernelId) !== epochBefore || sessionStops(kernelId).length > 0
      if (cancelled()) return stopped
      const prevModelId = entry.currentModelId || ''
      const modelOpt = entry.configOptions.find(o => o?.id === 'model' || o?.category === 'model')
      const variant = splitAcpVariant(m.engine, requested, flattenAcpConfigOptions(modelOpt?.options), entry.models)
      const rawModel = variant?.model || requested
      const cleanProvider = rawModel.startsWith('[') ? '' : provider
      // #132 What the session advertises decides which colon is a provider delimiter (resolveModelTarget).
      const choices = [...(entry.models?.length ? entry.models : lastModels), ...flattenAcpConfigOptions(modelOpt?.options)]
      const target = resolveModelTarget({ provider: cleanProvider, model: rawModel }, { choices })
      let reqEffort = String(effort || '').trim() || variant?.effort || ''
      // Restrict slash `/model` strictly to Hermes ACP. Non-Hermes ACP engines (claude-acp, codex-acp, dsh-acp,
      // devin-acp) MUST use standard ACP `session/set_config_option` (or `session/set_model`), never `/model` chat!
      const useHermesSlashModel = Boolean(m.engine === 'hermes' || m.id === 'hermes-acp')

      let modelResult = {
        ok: true,
        skipped: true,
        unsupported: false,
        rejected: false,
        reason: '',
        currentModelId: entry.currentModelId || '',
      }

      if (target.model && isDsh) {
        const resolveDshEntry = curEntry => {
          const curOpt = (curEntry.configOptions || []).find(o => o?.id === 'model' || o?.category === 'model')
          const curFlat = flattenAcpConfigOptions(curOpt?.options)
          const curChoices = [...(curEntry.models?.length ? curEntry.models : lastModels), ...curFlat]
          const curTarget = resolveModelTarget({ provider: cleanProvider, model: rawModel }, { choices: curChoices })
          const match = curOpt
            ? matchConfigOptionModelValue(curOpt, rawModel, curTarget)
            : { value: rawModel || curTarget.displayId, matched: false, flat: [] }
          return { modelOpt: curOpt, flat: match.flat, choices: curChoices, target: curTarget, chosenValue: match.value, matched: match.matched }
        }
        const checkCatalogKnowledge = (chosenValue, curTarget) => {
          const authDrifted = liveAuthDrifted()
          let inCatalog = catalogContainsModel(expectedCatalog?.models, {
            rawModel: chosenValue, provider: curTarget.provider, model: curTarget.model,
          })
          if (!inCatalog) {
            const local = readDshLocalConfig({ ...currentDshEnv(), meta: { harness: m.id, engine: m.engine } })
            if (local.hasConfig && !local.configFailed) {
              inCatalog = catalogContainsModel(local.models, {
                rawModel: chosenValue, provider: curTarget.provider, model: curTarget.model,
              })
            }
          }
          return { inCatalog, authDrifted, stale: catalogStale }
        }
        const rollbackDshModel = async curEntry => {
          if (!curEntry || !prevModelId || curEntry.currentModelId === prevModelId) return
          const curOpt = (curEntry.configOptions || []).find(o => o?.id === 'model' || o?.category === 'model')
          const curFlat = flattenAcpConfigOptions(curOpt?.options)
          if (!curOpt || !curFlat.some(o => o.value === prevModelId)) {
            curEntry.contextWindow = resolveModelContextWindow(curEntry.models?.length ? curEntry.models : lastModels, curEntry.currentModelId)
            return
          }
          try {
            const rbRes = await requestRpc(
              'session/set_config_option',
              { sessionId: curEntry.acpSessionId, configId: curOpt.id, value: prevModelId },
              { timeoutMs: m.timeouts.sessionNewMs },
            )
            if (Array.isArray(rbRes?.configOptions)) applyConfigOptions(curEntry, rbRes.configOptions)
            else curEntry.currentModelId = prevModelId
          } catch (rbErr) {
            log.warn?.(`[acp] ${m.id}: model rollback to ${prevModelId} failed`, { error: String(rbErr?.message || rbErr) })
          }
          curEntry.contextWindow = resolveModelContextWindow(curEntry.models?.length ? curEntry.models : lastModels, curEntry.currentModelId)
        }
        const tryReconnectDsh = async reason => {
          if (hasInFlightWork({ allowSelfSetModel: true })) {
            catalogStale = true
            catalogStaleReason = reason
            deferredCatalogRestart = true
            return { ok: false, busy: true }
          }
          const restarted = await restartStaleClient(reason, { allowSelfSetModel: true })
          if (cancelledDuringReconnect()) return { ok: false, cancelled: true }
          if (!restarted && client && hasInFlightWork({ allowSelfSetModel: true })) return { ok: false, busy: true }
          try {
            const nextEntry = await ensureLiveSessionEntry(sessionId, {
              modelConfig: { provider: cleanProvider, model: rawModel },
            })
            if (cancelledDuringReconnect()) return { ok: false, cancelled: true }
            return { ok: true, entry: nextEntry }
          } catch (recErr) {
            return { ok: false, error: recErr }
          }
        }

        let info = resolveDshEntry(entry)
        const preStatus = checkCatalogKnowledge(info.chosenValue, info.target)
        let reconnected = false
        let earlyDone = false

        const preStale = Boolean(preStatus.stale || preStatus.authDrifted || (!info.matched && preStatus.inCatalog))
        if (preStale && (!info.matched || !hasInFlightWork({ allowSelfSetModel: true }))) {
          const rec = await tryReconnectDsh('dsh 模型目录与常驻连接不一致，触发安全重连恢复')
          if (rec.cancelled) return stopped
          if (rec.busy) {
            if (!info.matched) {
              modelResult = {
                ok: false,
                skipped: false,
                unsupported: false,
                rejected: true,
                deferred: true,
                reason: `ModelRejected: dsh-acp 模型目录已更新，当前有进行中的回合，暂不中断连接；已延后至回合结束后自动重连，请待回合完成后重试切换模型 ${info.chosenValue}`,
                currentModelId: entry.currentModelId || '',
              }
              earlyDone = true
            }
          } else if (rec.error) {
            modelResult = {
              ok: false,
              skipped: false,
              unsupported: false,
              rejected: true,
              reason: `ModelRejected: dsh-acp 重连恢复失败：${String(rec.error?.message || rec.error).slice(0, 200)}`,
              currentModelId: entry.currentModelId || prevModelId,
            }
            earlyDone = true
          } else if (rec.ok) {
            entry = rec.entry
            reconnected = true
            info = resolveDshEntry(entry)
            if (info.modelOpt && info.flat.length > 0 && !info.matched) {
              await rollbackDshModel(entry)
              modelResult = {
                ok: false,
                skipped: false,
                unsupported: false,
                rejected: true,
                reason: `ModelRejected: 已自动重连 dsh-acp 并刷新配置，但引擎仍未提供模型 ${info.chosenValue}，请检查 DSH 配置或手动刷新引擎后改选可用模型`,
                currentModelId: entry.currentModelId || '',
              }
              earlyDone = true
            }
          }
        }

        for (let attempt = 0; !earlyDone && attempt < 2; attempt++) {
          if (cancelled()) return stopped
          const configId = info.modelOpt?.id || 'model'
          let attemptErr = null
          let readbackMismatch = false
          try {
            const cfgRes = await requestRpc(
              'session/set_config_option',
              { sessionId: entry.acpSessionId, configId, value: info.chosenValue },
              { timeoutMs: m.timeouts.sessionNewMs },
            )
            if (Array.isArray(cfgRes?.configOptions)) {
              applyConfigOptions(entry, cfgRes.configOptions)
            } else {
              entry.currentModelId = info.chosenValue
            }
            const readbackId = entry.currentModelId || ''
            const readbackMatches = !readbackId
              || readbackId === info.chosenValue
              || readbackId.toLowerCase() === info.chosenValue.toLowerCase()
              || modelMatchesTarget(readbackId, info.target, { choices: info.choices })
            if (readbackMatches) {
              modelResult = {
                ok: true,
                skipped: false,
                unsupported: false,
                rejected: false,
                reason: '',
                currentModelId: readbackId || info.chosenValue,
              }
              break
            }
            readbackMismatch = true
            attemptErr = new Error(`模型切换回读不一致：期望 ${info.chosenValue}，实际 ${readbackId}`)
          } catch (err) {
            attemptErr = err
            if (err?.code === 'ACP_TIMEOUT') {
              await cleanupTimedOutClient('setModel timed out', entry.acpSessionId)
            }
            const isUnsupported = err?.code === -32601 || /(?:unknown|unsupported) method|method not found|set_config_option.*unsupported|unsupported (?:operation|request|config(?:uration)?(?: option)?)/i.test(String(err?.message || ''))
            if (isUnsupported) {
              if (cancelled()) return stopped
              try {
                await requestRpc(
                  'session/set_model',
                  { sessionId: entry.acpSessionId, modelId: info.chosenValue },
                  { timeoutMs: m.timeouts.sessionNewMs },
                )
                entry.currentModelId = info.chosenValue
                modelResult = {
                  ok: true,
                  skipped: false,
                  unsupported: false,
                  rejected: false,
                  reason: '',
                  currentModelId: info.chosenValue,
                }
              } catch (setModelErr) {
                const smUnsupported = setModelErr?.code === -32601 || /(?:unknown|unsupported) method|method not found/i.test(String(setModelErr?.message || ''))
                modelResult = {
                  ok: false,
                  skipped: false,
                  unsupported: smUnsupported,
                  rejected: !smUnsupported,
                  reason: smUnsupported
                    ? `${m.id} 不支持运行时 model 配置项切换`
                    : `ModelRejected: ${String(setModelErr?.data?.details || setModelErr?.message || setModelErr).slice(0, 240)}`,
                  currentModelId: entry.currentModelId || '',
                }
              }
              break
            }
          }

          const detail = attemptErr?.data?.details || attemptErr?.data?.message || attemptErr?.message || String(attemptErr)
          if (!reconnected && isRecoverableModelRejection(attemptErr, { readbackMismatch })) {
            let freshStatus = checkCatalogKnowledge(info.chosenValue, info.target)
            if (!freshStatus.inCatalog && !freshStatus.stale && !freshStatus.authDrifted && typeof catalogReprobe === 'function') {
              try {
                const probed = await catalogReprobe()
                if (cancelled()) return stopped
                if (probed && typeof probed === 'object' && !probed.configFailed) {
                  expectedCatalog = {
                    models: Array.isArray(probed.models) ? probed.models : [],
                    authFingerprint: String(probed.authFingerprint || '').trim(),
                    stage: String(probed.stage || '').trim(),
                    localProviders: Array.isArray(probed.localProviders) ? probed.localProviders : [],
                  }
                  freshStatus = checkCatalogKnowledge(info.chosenValue, info.target)
                }
              } catch (probeErr) {
                log.warn?.(`[acp] ${m.id}: catalog reprobe failed during setModel recovery`, { error: String(probeErr?.message || probeErr) })
              }
            }
            if (freshStatus.inCatalog || freshStatus.stale || freshStatus.authDrifted) {
              const rec = await tryReconnectDsh('dsh set_config_option 拒绝新目录模型，触发重连自愈')
              if (rec.cancelled) return stopped
              if (rec.busy) {
                await rollbackDshModel(entry)
                modelResult = {
                  ok: false,
                  skipped: false,
                  unsupported: false,
                  rejected: true,
                  deferred: true,
                  reason: `ModelRejected: dsh-acp 返回 ${String(detail).slice(0, 140)}；新模型已存在于目录但当前仍有进行中的回合，无法立即重连，已延后至回合结束后自动重连`,
                  currentModelId: entry.currentModelId || '',
                }
                break
              }
              if (rec.error) {
                modelResult = {
                  ok: false,
                  skipped: false,
                  unsupported: false,
                  rejected: true,
                  reason: `ModelRejected: dsh-acp 切模失败（${String(detail).slice(0, 120)}），重连恢复失败：${String(rec.error?.message || rec.error).slice(0, 120)}`,
                  currentModelId: entry.currentModelId || prevModelId,
                }
                break
              }
              if (rec.ok) {
                entry = rec.entry
                reconnected = true
                info = resolveDshEntry(entry)
                if (info.modelOpt && info.flat.length > 0 && !info.matched) {
                  await rollbackDshModel(entry)
                  modelResult = {
                    ok: false,
                    skipped: false,
                    unsupported: false,
                    rejected: true,
                    reason: `ModelRejected: 已自动重探并重连 dsh-acp，但新连接仍不支持模型 ${info.chosenValue}（原始错误：${String(detail).slice(0, 140)}）`,
                    currentModelId: entry.currentModelId || '',
                  }
                  break
                }
                continue
              }
            }
          }

          await rollbackDshModel(entry)
          modelResult = {
            ok: false,
            skipped: false,
            unsupported: false,
            rejected: true,
            reason: reconnected
              ? `ModelRejected: 已自动重连 dsh-acp 并重试，但模型仍被拒绝：${String(detail).slice(0, 200)}`
              : (readbackMismatch ? String(detail) : `ModelRejected: ${String(detail).slice(0, 240)}`),
            currentModelId: entry.currentModelId || '',
          }
          break
        }
      } else if (target.model) {
      if (!useHermesSlashModel && modelOpt) {
        const chosenValue = resolveConfigOptionModelValue(modelOpt, rawModel, target)
        try {
          const cfgRes = await requestRpc(
            'session/set_config_option',
            { sessionId: entry.acpSessionId, configId: modelOpt.id, value: chosenValue },
            { timeoutMs: m.timeouts.sessionNewMs },
          )
          if (Array.isArray(cfgRes?.configOptions)) {
            applyConfigOptions(entry, cfgRes.configOptions)
          } else {
            entry.currentModelId = chosenValue
          }
          const readbackId = entry.currentModelId || ''
          const readbackMatches = !readbackId
            || readbackId === chosenValue
            || readbackId.toLowerCase() === chosenValue.toLowerCase()
            || modelMatchesTarget(readbackId, target, { choices })
          if (!readbackMatches) {
            modelResult = {
              ok: false,
              skipped: false,
              unsupported: false,
              rejected: true,
              reason: `模型切换回读不一致：期望 ${chosenValue}，实际 ${readbackId}`,
              currentModelId: readbackId,
            }
          } else {
            modelResult = {
              ok: true,
              skipped: false,
              unsupported: false,
              rejected: false,
              reason: '',
              currentModelId: readbackId || chosenValue,
            }
          }
        } catch (err) {
          if (err?.code === 'ACP_TIMEOUT') {
            await cleanupTimedOutClient('setModel timed out', entry.acpSessionId)
          }
          const detail = err?.data?.details || err?.data?.message || err?.message || String(err)
          const isUnsupported = err?.code === -32601 || /(?:unknown|unsupported) method|method not found|set_config_option.*unsupported|unsupported (?:operation|request|config(?:uration)?(?: option)?)/i.test(String(err?.message || ''))
          // Fallback to legacy ACP `session/set_model` when `set_config_option` is unsupported.
          if (isUnsupported) {
            if (cancelled()) return stopped
            try {
              await requestRpc(
                'session/set_model',
                { sessionId: entry.acpSessionId, modelId: chosenValue },
                { timeoutMs: m.timeouts.sessionNewMs },
              )
              entry.currentModelId = chosenValue
              modelResult = {
                ok: true,
                skipped: false,
                unsupported: false,
                rejected: false,
                reason: '',
                currentModelId: chosenValue,
              }
            } catch (setModelErr) {
              const smUnsupported = setModelErr?.code === -32601 || /(?:unknown|unsupported) method|method not found/i.test(String(setModelErr?.message || ''))
              modelResult = {
                ok: false,
                skipped: false,
                unsupported: smUnsupported,
                rejected: !smUnsupported,
                reason: smUnsupported
                  ? `${m.id} 不支持运行时 model 配置项切换`
                  : `ModelRejected: ${String(setModelErr?.data?.details || setModelErr?.message || setModelErr).slice(0, 240)}`,
                currentModelId: entry.currentModelId || '',
              }
            }
          } else {
            modelResult = {
              ok: false,
              skipped: false,
              unsupported: false,
              rejected: true,
              reason: `ModelRejected: ${String(detail).slice(0, 240)}`,
              currentModelId: entry.currentModelId || '',
            }
          }
        }
      } else if (!useHermesSlashModel) {
        // No model configOption exposed — try ACP `session/set_model` before honestly reporting unsupported.
        const chosenValue = rawModel || target.displayId
        try {
          await requestRpc(
            'session/set_model',
            { sessionId: entry.acpSessionId, modelId: chosenValue },
            { timeoutMs: m.timeouts.sessionNewMs },
          )
          entry.currentModelId = chosenValue
          modelResult = {
            ok: true,
            skipped: false,
            unsupported: false,
            rejected: false,
            reason: '',
            currentModelId: chosenValue,
          }
        } catch (err) {
          const isUnsupported = err?.code === -32601 || /(?:unknown|unsupported) method|method not found/i.test(String(err?.message || ''))
          modelResult = {
            ok: false,
            skipped: false,
            unsupported: isUnsupported,
            rejected: !isUnsupported,
            reason: isUnsupported
              ? `${m.id} 不支持运行时模型切换`
              : `ModelRejected: ${String(err?.data?.details || err?.message || err).slice(0, 240)}`,
            currentModelId: entry.currentModelId || '',
          }
        }
      } else {
        // #132 Hermes. A target that is not an explicit (provider, model) pair goes through Hermes' own picker:
        // `session/set_config_option` with the model option (acp_adapter/gateway_server.py set_config_option →
        // set_session_model), so Hermes splits the value with the providers it knows (hermes_cli/models.py
        // parse_model_input) and WishRun keeps no copy of that list. An explicit pair, or a Hermes without the model
        // picker, uses `/model <model> --provider <provider>`: Hermes keeps an explicit provider's model as written. A
        // slash `/model <provider>:<model>` without --provider would not switch provider (model_switch.py
        // _route_from_model_input reads the colon as a vendor slug on the current provider).
        entry.modelWarning = null
        const pickValue = modelOpt ? (target.choice || (target.source === 'explicit' ? '' : target.displayId)) : ''
        try {
          let first = pickValue ? await pickHermesModel(entry, modelOpt, pickValue) : null
          if (cancelled()) return stopped
          if (!first) {
            const cmd = target.provider
              ? `/model ${target.model} --provider ${target.provider}`
              : `/model ${target.model}`
            first = await runInternalSlashPrompt(entry, cmd)
            if (cancelled()) return stopped
          }
          const parsedFirst = parseModelReplyText(first.replyText)
          let readbackId = first.configUpdated && first.currentModelId ? first.currentModelId : ''

          // Read back live model state when config_option_update did not deliver currentModelId.
          if (!readbackId && !parsedFirst.rejected) {
            try {
              const check = await runInternalSlashPrompt(entry, '/model')
              if (check.configUpdated && check.currentModelId) {
                readbackId = check.currentModelId
              } else {
                const parsedCheck = parseModelReplyText(check.replyText)
                readbackId = parsedCheck.combined || parsedFirst.combined || entry.currentModelId || ''
              }
            } catch (err) {
              if (err?.stopReason === 'cancelled' || cancelled()) throw err
              readbackId = parsedFirst.combined || entry.currentModelId || ''
            }
          }

          // A guarded pick the kernel declined (answerPermission) and a pick held for the next turn change nothing
          // now; both are said in the reason, neither counts as applied.
          const warning = entry.modelWarning ? `；模型警告需要用户本人确认，WishRun 未代为同意（${entry.modelWarning.title}）` : ''
          const deferred = /applies from your next message/i.test(first.replyText)
          if (parsedFirst.rejected) {
            modelResult = {
              ok: false,
              skipped: false,
              unsupported: false,
              rejected: true,
              reason: `ModelRejected: ${first.replyText.slice(0, 240) || target.displayId}${warning}`,
              currentModelId: readbackId || entry.currentModelId || '',
            }
          } else if (!(readbackId && (readbackId === pickValue || modelMatchesTarget(readbackId, target, { choices })))) {
            modelResult = {
              ok: false,
              skipped: false,
              unsupported: false,
              rejected: true,
              deferred,
              reason: deferred
                ? `模型切换已延后到下一轮（Hermes 会话仍有回合在运行），本轮未确认生效：期望 ${target.displayId}，实际 ${readbackId || '未知'}${warning}`
                : `模型切换回读不一致：期望 ${target.displayId}，实际 ${readbackId || '未知'}${warning}`,
              currentModelId: readbackId || entry.currentModelId || '',
            }
          } else {
            entry.currentModelId = readbackId
            modelResult = {
              ok: true,
              skipped: false,
              unsupported: false,
              rejected: false,
              reason: '',
              currentModelId: readbackId,
            }
          }
        } catch (err) {
          if (err?.code === 'ACP_TIMEOUT') {
            await cleanupTimedOutClient('setModel timed out', entry.acpSessionId)
          }
          const detail = err?.data?.details || err?.data?.message || err?.message || String(err)
          const warning = entry.modelWarning ? `；模型警告需要用户本人确认，WishRun 未代为同意（${entry.modelWarning.title}）` : ''
          modelResult = {
            ok: false,
            skipped: false,
            unsupported: false,
            rejected: true,
            reason: `ModelRejected: ${String(detail).slice(0, 240)}${warning}`,
            currentModelId: entry.currentModelId || '',
          }
        }
      }
    }

    let effortResult = {
      ok: true,
      skipped: true,
      unsupported: false,
      reason: '',
      value: entry.currentEffort || '',
    }

    // A model switch can replace the option list. Decide on the reset only now, before applying speed.
    const resetEffort = !reqEffort && effortResettable(entry)
    if (resetEffort) reqEffort = 'default'
    if (reqEffort && !modelResult.rejected) {
      if (cancelled()) return stopped
      const effortOpt = effortOption(entry)
      const toDefault = reqEffort.toLowerCase() === 'default'
      if (toDefault && entry.effortPinned === false) {
        // Already handed back. A speed change may still need this call, but there is no new effort readback.
        effortResult = { ...effortResult, skipped: false }
      } else if (!effortOpt || (toDefault && !supportsDefault(effortOpt))) {
        effortResult = {
          ok: false,
          skipped: false,
          unsupported: true,
          reason: effortFailure(reqEffort, effortOpt ? `${m.id} 未提供 default 档位` : `${m.id} 未提供 reasoning_effort 控制面`),
          value: entry.currentEffort || '',
        }
      } else if (toDefault && entry.resetMismatch && entry.resetMismatch.model === entry.currentModelId && entry.resetMismatch.value === entry.currentEffort) {
        // A concrete level in place of default is not confirmation. Keep reporting the mismatch without
        // writing again on every turn. A changed model or reading, or setting another override, allows a retry.
        effortResult = entry.resetMismatch.result
      } else {
        // #132 Three values: the one requested, the one the session reads back, and the one the provider is sent. Only
        // a readback of this request confirms it: the option list in the reply, or a config_option_update that came
        // while it ran. No readback (no list, no effort option, an empty current value) is unconfirmed, never filled
        // in from the request or the old value. The sent value stays unknown: Hermes routes a level per provider
        // (agent/reasoning_effort.py, e.g. Kimi K3 sends high for medium) and ACP shows only the session's level, so
        // no model's level list is kept here. Hermes `default` hands the level back to the profile and reads back the
        // level then in force (acp_adapter/gateway_session_meta.py config_options), so any readback confirms it.
        const updates = entry.configUpdates || 0
        const pinned = entry.effortPinned
        if (!toDefault) entry.effortPinned = true
        entry.resetMismatch = null
        try {
          const cfgRes = await requestRpc(
            'session/set_config_option',
            { sessionId: entry.acpSessionId, configId: effortOpt.id, value: reqEffort },
            { timeoutMs: m.timeouts.sessionNewMs },
          )
          const readEffort = options => {
            const eOpt = options.find(o => o && (o.id === effortOpt.id || o.category === 'thought_level'))
            const v = eOpt?.currentValue
            return typeof v === 'string' && v.trim() ? v.trim() : ''
          }
          let readback = ''
          if (Array.isArray(cfgRes?.configOptions)) {
            applyConfigOptions(entry, cfgRes.configOptions)
            readback = readEffort(cfgRes.configOptions)
          } else if ((entry.configUpdates || 0) !== updates) {
            readback = readEffort(entry.configOptions || [])
          }
          entry.currentEffort = readback
          const confirms = readback && (readback.toLowerCase() === reqEffort.toLowerCase() || (gateway && toDefault))
          if (!readback) {
            effortResult = {
              ok: false,
              skipped: false,
              unsupported: false,
              readback: 'missing',
              reason: effortFailure(reqEffort, '未回读确认：引擎回包没有推理档位的当前值'),
              value: '',
            }
          } else if (!confirms) {
            effortResult = {
              ok: false,
              skipped: false,
              unsupported: false,
              readback: 'mismatch',
              reason: effortFailure(reqEffort, `回读为 ${formatEffortLabel(readback)}`),
              value: readback,
            }
            if (toDefault) entry.resetMismatch = { model: entry.currentModelId, value: readback, result: effortResult }
          } else {
            if (toDefault) entry.effortPinned = false
            effortResult = {
              ok: true,
              skipped: false,
              unsupported: false,
              readback: 'confirmed',
              reason: '',
              value: readback,
            }
          }
        } catch (err) {
          if (err?.code === 'ACP_TIMEOUT') {
            await cleanupTimedOutClient('setConfigOption timed out', entry.acpSessionId)
          }
          const isUnsupported = err?.code === -32601 || /unknown method|method not found|unsupported/i.test(String(err?.message || ''))
          if (isUnsupported) entry.effortPinned = pinned
          effortResult = {
            ok: false,
            skipped: false,
            unsupported: isUnsupported,
            reason: isUnsupported
              ? effortFailure(reqEffort, `${m.id} 不支持 reasoning_effort 配置项`)
              : effortFailure(reqEffort, `reasoning_effort 设置失败：${String(err?.data?.details || err?.message || err).slice(0, 200)}`),
            value: entry.currentEffort || '',
          }
        }
      }
    }

    const reqSpeed = normalizeSpeedMode(speedMode)
    let speedResult = {}
    if (reqSpeed !== 'inherit' && !modelResult.rejected) {
      if (cancelled()) return stopped
      speedResult = { speed: await applySpeedMode(entry, reqSpeed) }
    }

    // #132 No ACP engine reports the level its provider is actually sent; say so instead of implying the readback.
    if (reqEffort && !effortResult.skipped) effortResult = { ...effortResult, requested: reqEffort, wireStatus: 'unknown', ...(resetEffort ? { reset: true } : {}) }
    if (!modelResult.rejected && cancelled()) return stopped
    const currentModelId = entry.currentModelId || modelResult.currentModelId || ''
    const currentEffort = entry.currentEffort || effortResult.value || ''
    const modelPool = entry.models?.length ? entry.models : lastModels
    const contextWindow = resolveModelContextWindow(modelPool, currentModelId)
    entry.contextWindow = contextWindow

      if (target.model && modelResult.rejected) {
        return {
          ok: false,
          unsupported: false,
          rejected: true,
          ...(modelResult.deferred ? { deferred: true } : {}),
          reason: modelResult.reason,
          currentModelId,
          currentEffort,
          contextWindow,
          model: modelResult,
          effort: effortResult,
          ...speedResult,
        }
      }
      if (target.model && modelResult.unsupported) {
        return { ok: false, unsupported: true, rejected: false, reason: modelResult.reason, currentModelId, currentEffort, contextWindow, model: modelResult, effort: effortResult, ...speedResult }
      }
      if (!target.model && reqEffort && !resetEffort && effortResult.unsupported) {
        return { ok: false, unsupported: true, rejected: false, reason: effortResult.reason, currentModelId, currentEffort, contextWindow, model: modelResult, effort: effortResult, ...speedResult }
      }
      return {
        ok: true,
        unsupported: false,
        rejected: false,
        reason: effortResult.unsupported || !effortResult.ok ? effortResult.reason : '',
        currentModelId,
        currentEffort,
        contextWindow,
        model: modelResult,
        effort: effortResult,
        ...speedResult,
      }
    } finally {
      activeSetModel--
      maybeFlushDeferredRestart()
    }
  }

  // #229 (replaces the #137 in-adapter recycle). An instance of this adapter belongs to the installation it was
  // created for. When the host resolves to another one, the follower (./follow.mjs) creates the next instance and
  // marks this one superseded: it stops advertising its handshake, models, health and catalog, takes no new work,
  // gives up every session that has nothing on the wire (releaseIdleSessions; the next instance resumes them as after
  // a process restart, G13), keeps only the turns already in flight and the stops owed for them, and its process is
  // stopped as soon as those are settled (retireProcess). #130 is untouched: a stop is released only by the original
  // reply or the user's acknowledgement, on the instance that owns it.
  let launchEnv, binaryId = '', retiring = false
  function hermesCommand() {
    const child = m.envAllowlist ? launchEnv : { ...process.env, ...launchEnv }
    if (m.command !== 'hermes') return windowsLaunchCommand(manifest, m.command, child)
    return resolveNativeBinary(manifest, { env: child }).path || m.command
  }

  const adapter = {
    id: m.id,
    manifest: m,
    get permission() { return policy },
    get mode() { return modeId },
    get agentInfo() { return retiring ? null : agentInfo },
    get agentCapabilities() { return agentCapabilities },
    get models() { return retiring ? [] : lastModels },
    get catalogSeq() { return catalogSeq },
    ...(gateway ? { onHermesCatalog(fn) {
      catalogListeners.add(fn)
      if (lastCatalog) fn(lastCatalog)
      return () => catalogListeners.delete(fn)
    } } : { onCatalog(fn) {
      acpCatalogListeners.add(fn)
      if (lastAcpCatalog) fn(lastAcpCatalog)
      return () => acpCatalogListeners.delete(fn)
    } }),
    get isolation() { return isolation },
    get pid() { return client?.pid ?? null },
    /** #58: `{ state, reason, stage, at }` measured by this process (unknown | available | needs-auth | not-installed | error). */
    health: () => retiring ? { state: 'unknown' } : { ...health },

    onUpdate(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },

    start,

    async detect() {
      if (agentInfo && client && client.running !== false) return { installed: true, version: String(agentInfo.version || '') }
      try {
        await start()
        return { installed: true, version: String(agentInfo?.version || '') }
      } catch (err) {
        log.warn?.('[acp] detect failed', { error: String(err?.message || err) })
        return { installed: false, version: '' }
      }
    },

    /** Create (or reuse) the ACP session for a kernel session. mcpServers must be supplied every time. */
    createSession,

    setModel,

    hasSession(sessionId) {
      return sessions.has(String(sessionId))
    },

    getSessionLastActivity(sessionId) {
      return Number(sessions.get(String(sessionId))?.lastUpdateAt || 0)
    },

    getSessionProcessInfo(sessionId) {
      const entry = sessions.get(String(sessionId))
      if (!entry || !client) return null
      const rootPid = client.ownPid ?? null
      const otherEntries = [...prompts].map(t => t.entry).filter(e => e && e !== entry)
      const shared = otherEntries.length > 0
      const beforeKeys = entry.processesBefore?.client === client && entry.processesBefore.before
        ? new Set(entry.processesBefore.before.keys())
        : null
      let sessionEngineKeys = null
      if (SESSION_CLOSE_ENGINES.has(m.id)
        && entry.processesAtOpen?.client === client && entry.processesAtOpen.before
        && entry.processesAtPrompt?.client === client && entry.processesAtPrompt.before) {
        const own = [...entry.processesAtPrompt.before.keys()].filter(k => !entry.processesAtOpen.before.has(k))
        if (own.length) sessionEngineKeys = new Set(own)
      }
      return {
        pid: rootPid,
        includeRoot: false,
        cwd: entry.cwd || '',
        shared,
        otherCwds: shared ? otherEntries.map(e => e.cwd).filter(Boolean) : [],
        beforeKeys,
        sessionEngineKeys,
        ioBytes: Number(entry.outputBytes || 0),
      }
    },

    getSessionModel(sessionId) {
      const entry = sessions.get(String(sessionId))
      if (!entry) return null
      const modelPool = entry.models?.length ? entry.models : lastModels
      const contextWindow = parseContextWindow(entry.contextWindow) ?? resolveModelContextWindow(modelPool, entry.currentModelId)
      const speed = readSessionSpeed(m.engine, entry.configOptions)
      return {
        currentModelId: entry.currentModelId || '',
        currentEffort: entry.currentEffort || '',
        ...(speed ? { speed } : {}),
        ...(effortResettable(entry) ? { effortPin: 'set' } : entry.effortPinned === false ? { effortPin: 'default' } : {}),
        models: modelPool || [],
        contextWindow,
      }
    },

    async compact(sessionId, { instruction = '' } = {}) {
      const cancelled = cancellationGuard(sessionId)
      const entry = await ensureLiveSessionEntry(sessionId)
      if (cancelled(entry)) return { command: '', stopReason: 'cancelled', usage: null }
      // ACP v1 has no standalone session/compact RPC; compaction is triggered via slash command on session/prompt
      // (claude-acp & codex-acp advertise `compact`; hermes-acp advertises `compress`). It is a full-context model
      // summarization turn, bounded by manifest `timeouts.compactMs`.
      const advertised = entry.availableCommands?.has('compact') || entry.availableCommands?.has('compress')
      // #58: a harness whose manifest says compaction=false and whose session advertised neither command gets no
      // slash command: dsh 0.2.2-rc.5 answers "/compact" as plain chat ("Context compacted") while context used grows
      // (evidence/k58/kernel-probe/dsh-acp.json), which would be a faked compaction.
      if (m.matrix.compaction === false && !advertised) {
        return { command: '', stopReason: '', usage: null, unsupported: true, reason: `${m.id}: manifest capabilities.compaction=false and the session advertised no compact/compress command` }
      }
      const cmd = entry.availableCommands?.has('compact')
        ? '/compact'
        : (entry.availableCommands?.has('compress') || m.engine === 'hermes' || m.id === 'hermes-acp'
            ? '/compress'
            : '/compact')
      const extra = String(instruction || '').trim()
      const body = extra ? `${cmd} ${extra}` : cmd
      // The compaction turn starts its own reasoning-tail segment (hermes-acp only).
      entry.reasoningTail = isHermesAcpManifest(m) ? newReasoningTailState() : null
      let result
      try {
        result = await runCompaction(entry, body, cancelled)
      } catch (err) {
        if (err?.code === 'ACP_TIMEOUT') {
          log.error?.(`[acp] ${m.id}: compact (${cmd}) timed out after ${m.timeouts.compactMs} ms for session ${sessionId}`)
          await cleanupTimedOutClient('compact timed out', entry.acpSessionId)
        }
        throw err
      }
      return {
        command: cmd,
        stopReason: String(result?.stopReason || 'end_turn'),
        usage: m.capabilities.usage ? result?.usage || null : null,
      }
    },

    async prompt(sessionId, text) {
      const kernelId = String(sessionId)
      const cancelled = cancellationGuard(sessionId)
      const entry = await ensureLiveSessionEntry(sessionId)
      if (cancelled(entry)) return { stopReason: 'cancelled', usage: null }
      entry.reclaimed = null
      const body = String(text)
      // Normal turns have no timeout: ended by result or session/cancel (120 s budget is per MCP RPC, not per turn).
      // Explicit /compact or /compress slash commands run a full-context summarization turn bounded by `compactMs`.
      const isCompact = /^\/(?:compact|compress)(?:\s|$)/i.test(body.trim())
      let processesBefore = null
      // A compaction starts no commands; a client without a process of its own has nothing to read.
      if (!isCompact && client?.descendants) {
        processesBefore = await processesBeforeTurn(kernelId)
        if (entry.exitError) throw entry.exitError
        if (cancelled(entry)) {
          observeIdleStops()
          maybeFlushDeferredRestart()
          return { stopReason: 'cancelled', usage: null }
        }
      }
      if (!isCompact && entry.processesAtPrompt === undefined) entry.processesAtPrompt = processesBefore
      const reqOpts = isCompact ? { timeoutMs: m.timeouts.compactMs } : undefined
      let attemptBody = body
      let firstAttemptUsage = null
      let retryContext = null
      let result
      for (let attempt = 0; attempt <= AUTO_MODE_CLASSIFIER_MAX_RETRIES; attempt++) {
        const turnTail = newTurnTail()
        const turnAutoMode = createAutoModeTurnTracker()
        entry.turnTail = turnTail
        entry.autoModeTurn = turnAutoMode
        entry.processesBefore = processesBefore
        // New turn → new reasoning-tail segment (hermes-acp only).
        entry.reasoningTail = isHermesAcpManifest(m) ? newReasoningTailState() : null
        try {
          result = await runTurn(entry, attemptBody, reqOpts, { cancelled, follow: !isCompact })
          // codex-acp can end the turn normally after the provider rejects the selected model.
          // Only recognize the complete provider diagnostic, never a passage in a worker report.
          if (m.id === 'codex-acp' && !isCompact && !turnTail.usedTool && (!result?.stopReason || result.stopReason === 'end_turn')
            && isCodexModelRejection(turnTail.text)) {
            throw new Error('ModelRejected: 当前 ChatGPT 账号不支持所选 Codex 模型，请切换为账号可用的模型')
          }
          // #238 Path 2: premature end_turn right after an unresolved transient auto-mode classifier block.
          if (attempt < AUTO_MODE_CLASSIFIER_MAX_RETRIES && !isCompact && !cancelled(entry) && !disposed && !draining && !retiring && (!gateway || !sessionStops(kernelId).length)) {
            const decision = turnAutoMode.canRetryOnEndTurn({ stopReason: result?.stopReason, tailText: turnTail.text })
            if (decision.retry) {
              const ok = await waitRetryBackoff(kernelId, retryDelayMs, () => cancelled(entry) || disposed || Boolean(draining) || retiring || sessions.get(kernelId) !== entry)
              if (!ok) {
                autoModeMetrics.recordSkippedCancelled({ sessionId: kernelId, kind: decision.kind, reason: decision.reason, toolName: decision.toolName, path: 'end-turn' })
                if (cancelled(entry)) return { stopReason: 'cancelled', usage: null }
                break
              }
              firstAttemptUsage = m.capabilities.usage ? result?.usage || null : null
              retryContext = { path: 'end-turn', kind: decision.kind, reason: decision.reason, toolName: decision.toolName }
              autoModeMetrics.recordRetryAttempt({ sessionId: kernelId, attempt: attempt + 1, ...retryContext })
              log.warn?.(`[acp] ${m.id}: auto-mode classifier transient block stopped turn early; retrying once after ${retryDelayMs} ms`, {
                harness: m.id, sessionId: kernelId, acpSessionId: entry.acpSessionId, attempt: attempt + 1, maxRetries: AUTO_MODE_CLASSIFIER_MAX_RETRIES, delayMs: retryDelayMs, ...retryContext,
              })
              emitFor(entry.acpSessionId, { type: 'status', phase: 'working', message: `自动模式分类器瞬时无法评估，${retryDelayMs} ms 后自动重试一次（仅重试被阻断步骤）` })
              attemptBody = buildAutoModeContinuationPrompt(decision)
              continue
            }
          }
          if (attempt > 0 && retryContext) {
            const stillBlocked = turnAutoMode.canRetryOnEndTurn({ stopReason: result?.stopReason, tailText: turnTail.text })
            if (stillBlocked.retry) {
              autoModeMetrics.recordRetryFailed({ sessionId: kernelId, attempt, path: retryContext.path, kind: stillBlocked.kind, reason: stillBlocked.reason, toolName: stillBlocked.toolName })
              log.warn?.(`[acp] ${m.id}: auto-mode classifier transient retry remained blocked; preserving fail-closed outcome`, {
                harness: m.id, sessionId: kernelId, acpSessionId: entry.acpSessionId, attempt, maxRetries: AUTO_MODE_CLASSIFIER_MAX_RETRIES, kind: stillBlocked.kind, reason: stillBlocked.reason, toolName: stillBlocked.toolName,
              })
            } else {
              autoModeMetrics.recordRetrySucceeded({ sessionId: kernelId, attempt, ...retryContext })
              log.info?.(`[acp] ${m.id}: auto-mode classifier transient retry succeeded`, {
                harness: m.id, sessionId: kernelId, acpSessionId: entry.acpSessionId, attempt, ...retryContext,
              })
            }
          }
          break
        } catch (err) {
          // #91: a JSON-RPC error whose own text says nothing (hermes acp: INTERNAL_ERROR "Internal error" /
          // data.details "admitted_turn_failed") gets the turn's closing agent message attached, unchanged.
          attachTurnTail(err, turnTail)
          // #238 Path 1: transient auto-mode classifier prompt error with strict zero-executed-tools side-effect guard.
          if (attempt < AUTO_MODE_CLASSIFIER_MAX_RETRIES && !isCompact && !cancelled(entry) && !disposed && !draining && !retiring && (!gateway || !sessionStops(kernelId).length)) {
            const decision = turnAutoMode.canRetryOnPromptError(err)
            if (decision.retry) {
              if (!turnAutoMode.transientBlockCount) {
                autoModeMetrics.recordTransientBlock({ sessionId: kernelId, kind: decision.kind, reason: decision.reason, path: 'prompt-error' })
              }
              const ok = await waitRetryBackoff(kernelId, retryDelayMs, () => cancelled(entry) || disposed || Boolean(draining) || retiring || sessions.get(kernelId) !== entry)
              if (!ok) {
                autoModeMetrics.recordSkippedCancelled({ sessionId: kernelId, kind: decision.kind, reason: decision.reason, path: 'prompt-error' })
                if (cancelled(entry)) return { stopReason: 'cancelled', usage: null }
              } else {
                retryContext = { path: 'prompt-error', kind: decision.kind, reason: decision.reason, toolName: '' }
                autoModeMetrics.recordRetryAttempt({ sessionId: kernelId, attempt: attempt + 1, ...retryContext })
                log.warn?.(`[acp] ${m.id}: auto-mode classifier transient prompt error; retrying once after ${retryDelayMs} ms`, {
                  harness: m.id, sessionId: kernelId, acpSessionId: entry.acpSessionId, attempt: attempt + 1, maxRetries: AUTO_MODE_CLASSIFIER_MAX_RETRIES, delayMs: retryDelayMs, ...retryContext,
                })
                emitFor(entry.acpSessionId, { type: 'status', phase: 'working', message: `自动模式分类器瞬时无法评估，${retryDelayMs} ms 后自动重试一次` })
                continue
              }
            } else if (decision.skipReason === 'side-effects-present') {
              if (!turnAutoMode.transientBlockCount) {
                autoModeMetrics.recordTransientBlock({ sessionId: kernelId, kind: decision.kind, reason: decision.reason, path: 'prompt-error' })
              }
              autoModeMetrics.recordSkippedSideEffects({ sessionId: kernelId, kind: decision.kind, reason: decision.reason, path: 'prompt-error' })
              log.warn?.(`[acp] ${m.id}: auto-mode classifier transient error NOT retried because tools already executed in turn (avoiding duplicate side effects)`, {
                harness: m.id, sessionId: kernelId, acpSessionId: entry.acpSessionId, completedTools: turnAutoMode.completedToolCount, nonTransientFailedTools: turnAutoMode.nonTransientFailedToolCount, inFlightTools: turnAutoMode.inFlightCount, kind: decision.kind, reason: decision.reason,
              })
            }
          }
          if (attempt > 0 && retryContext) {
            if (!turnAutoMode.transientBlockCount && classifyTransientAutoModeError(err).transient) {
              autoModeMetrics.recordTransientBlock({ sessionId: kernelId, kind: retryContext.kind, reason: String(err?.message || err), path: retryContext.path })
            }
            autoModeMetrics.recordRetryFailed({ sessionId: kernelId, attempt, path: retryContext.path, kind: retryContext.kind, reason: String(err?.message || err) })
            log.warn?.(`[acp] ${m.id}: auto-mode classifier transient retry failed; preserving fail-closed error`, {
              harness: m.id, sessionId: kernelId, acpSessionId: entry.acpSessionId, attempt, maxRetries: AUTO_MODE_CLASSIFIER_MAX_RETRIES, error: String(err?.message || err).slice(0, 300),
            })
          }
          if (classifyHarnessAvailability(err).state === 'needs-auth') {
            // Selecting the API provider must not disable a separately signed-in account.
            const modelOpt = entry.configOptions.find(o => o?.id === 'model' || o?.category === 'model')
            if (m.engine === 'dsh' && dshAccountDefault(modelOpt, false) && entry.currentModelId === modelOpt.currentValue) {
              setHealth('unknown', 'DeepSeek API 线路需要授权，可在供应商中选择 DeepSeek 账号', 'session/prompt')
              err.message = `DeepSeek API 线路需要授权，可切换至 DeepSeek 账号。${err.message}`
            } else failHealth(err, 'session/prompt')
          }
          if (isCompact && err?.code === 'ACP_TIMEOUT') {
            log.error?.(`[acp] ${m.id}: compact prompt timed out after ${m.timeouts.compactMs} ms for session ${sessionId}`)
            await cleanupTimedOutClient('compact timed out', entry.acpSessionId)
          }
          throw err
        } finally {
          if (entry.turnTail === turnTail) entry.turnTail = null
          if (entry.autoModeTurn === turnAutoMode) entry.autoModeTurn = null
          if (entry.processesBefore === processesBefore) entry.processesBefore = null
        }
      }
      if (!isCompact) setHealth('available', `一次 session/prompt 完成（${[agentInfo?.name || m.id, agentInfo?.version].filter(Boolean).join(' ')}）`, 'session/prompt')
      const finalUsage = m.capabilities.usage ? mergeRetryPromptUsage(firstAttemptUsage, result?.usage || null, { cumulative: gateway }) : null
      return { stopReason: String(result?.stopReason || 'end_turn'), usage: finalUsage }
    },

    /**
     * #58 probe: can this harness take the kernel's per-session HTTP MCP server? Pure check against the agent's
     * advertised capability and the manifest (nothing is contacted); a refusal is recorded in health().
     */
    checkKernelMcp() {
      try {
        mcpServersForAgent([{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:1/mcp/probe', headers: [] }])
        return true
      } catch (err) {
        failHealth(err, 'mcp')
        return false
      }
    },

    /** #58 probe: record a failure the caller observed (probe prompt timeout, …) as the harness availability. */
    recordFailure(err, stage = 'probe') { failHealth(err, stage) },

    async discardSession(sessionId, { probe = false } = {}) {
      const kernelId = String(sessionId)
      epochs.delete(kernelId)
      wakeRetryWaiters(kernelId)
      const pending = sessionStops(kernelId)
      const firstDiscard = pending.some(stop => !stop.discarded)
      for (const stop of pending) {
        stop.discarded = true
        stop.deleteProbe ||= probe
      }
      const entry = sessions.get(kernelId) || detached.get(kernelId)
      if (!entry) return firstDiscard
      detached.delete(kernelId)
      sessions.delete(kernelId)
      if (byAcpId.get(entry.acpSessionId) === kernelId) byAcpId.delete(entry.acpSessionId)
      // A parked session has nothing to cancel. Its close is repeated: the first one may have failed.
      if (!pending.some(stop => stop.acpId === entry.acpSessionId)) await retireAcpSession(entry.acpSessionId, probe, Boolean(entry.parked))
      return true
    },

    /** #417 The session is open, and this engine can close it and restore it later. */
    canPark: sessionId => sessions.has(String(sessionId)) && canPark(),
    isParked: sessionId => Boolean(detached.get(String(sessionId))?.parked),

    /**
     * #417 Close a session nobody is using, so that its engine process ends, and keep the record that restores it: the
     * next call finds it in `detached` and brings it back under the same id, as after a process restart. Resolves to
     * whether it was given up. Otherwise nothing has changed: the engine is not known to restore what it closes, or
     * there is a turn, a held stop, use within `idleMs`, a command still running (or no way to tell), or `busy()`: the
     * caller's own reasons, among them any other call on this session that has not returned.
     */
    async parkSession(sessionId, { idleMs = 0, busy = () => false } = {}) {
      const kernelId = String(sessionId)
      const entry = sessions.get(kernelId)
      const owner = client
      const lastUse = () => Math.max(entry.usedAt, entry.lastUpdateAt || 0)
      const seen = entry && lastUse() // a whole turn may pass while its processes are read, and what it started is not among them
      const idle = () => sessions.get(kernelId) === entry && client === owner && !disposed && !draining && !retiring
        && !entry.prompting && !stoppedWork(entry) && !sessionStops(kernelId).length
        && lastUse() === seen && Date.now() - seen >= idleMs && !busy()
      if (!entry || !canPark() || !idle()) return false
      const where = { harness: m.id, sessionId: kernelId, acpSessionId: entry.acpSessionId }
      await turnCommands.pending(kernelId)
      // Without a prompt it has started nothing.
      const left = entry.processesAtPrompt === undefined ? [] : await turnCommands.left(
        { opened: entry.processesAtOpen, prompted: entry.processesAtPrompt },
        { cwd: entry.cwd, shared: !SESSION_CLOSE_ENGINES.has(m.id) },
      )
      if (!left || left.length) {
        const kept = left ? `commands still running: ${left.map(p => p.pid).join(', ')}` : 'its processes cannot be read'
        if (entry.parkRefused !== kept) log.info?.(`[acp] idle session kept open: ${kept}`, where)
        entry.parkRefused = kept
        return false
      }
      if (!idle()) return false // looking took a moment
      sessions.delete(kernelId)
      if (byAcpId.get(entry.acpSessionId) === kernelId) byAcpId.delete(entry.acpSessionId)
      detached.set(kernelId, { ...sessionRecord(entry), parked: true })
      const closing = retireAcpSession(entry.acpSessionId, false, true).finally(() => parking.delete(kernelId))
      parking.set(kernelId, closing)
      if (await closing) log.info?.('[acp] idle session closed; its next message restores it', where)
      else log.warn?.('[acp] idle session given up, but the engine did not confirm the close; its next message restores it', where)
      return true
    },

    // `reclaim: { worktreePath }` (#414): the user stops the card for good, so the commands this turn started in that
    // worktree end with it. Without it (a steer, a rework, the watchdog) the session goes on and they are left alone.
    async cancel(sessionId, { graceMs = m.timeouts.cancelMs, reclaim = null } = {}) {
      epochs.delete(String(sessionId))
      wakeRetryWaiters(sessionId)
      const entry = sessions.get(String(sessionId))
      if (!entry) {
        for (const s of sessionStops(sessionId)) {
          // The old process is gone, but its gateway turn may still be running. No other process can cancel or
          // confirm it (holdGatewayStop); it waits for the user's acknowledgement.
          if (s.cleaning || s.exited) continue
          if (s.gen !== generation) continue
          abandonAcpSession(s.acpId)
          observeIdleStops(s)
        }
        return
      }
      const turns = [...prompts].filter(turn => turn.entry === entry)
      for (const turn of turns) armCancel(turn, Number.isSafeInteger(graceMs) && graceMs > 0 ? graceMs : m.timeouts.cancelMs)
      if (reclaim && entry.processesBefore) {
        const kernelId = String(sessionId)
        const owner = client
        entry.reclaimed = entry.processesBefore
        await turnCommands.stop(entry.processesBefore, { sessionId: kernelId, worktreePath: reclaim.worktreePath, stopped: waitForCancellation(kernelId) })
        // The cancel is for the turn that was running, not for one begun while its processes were read.
        if (client !== owner || [...prompts].some(turn => turn.entry === entry && !turns.includes(turn))) return
      }
      abandonAcpSession(entry.acpSessionId)
    },

    // #414 Also waits, within its own bound, for the stopped turn's commands: the caller may remove the worktree next.
    async waitForCancellation(sessionId) {
      const outcome = await waitForCancellation(sessionId)
      const ending = turnCommands.pending(String(sessionId))
      if (ending) await ending
      return outcome
    },
    acknowledgeStop,
    heldStops,
    // Hermes keeps turns in a gateway that outlives this process: its stops can be held unconfirmed.
    get gateway() { return gateway },
    // #134: Hermes gateway returns session-cumulative token counters in PromptResponse.usage; other ACP harnesses are per-turn.
    get usageScope() { return gateway ? USAGE_SCOPES.sessionCumulative : USAGE_SCOPES.turn },
    getSessionUsageContext(sessionId) {
      const entry = sessions.get(String(sessionId))
      if (!entry) return null
      return {
        scope: gateway ? USAGE_SCOPES.sessionCumulative : USAGE_SCOPES.turn,
        acpSessionId: entry.acpSessionId,
        sessionOpened: entry.openedHow || 'reused',
      }
    },
    unconfirmedGatewayStops() {
      return gateway ? [...stops].map(({ kernelId, acpId }) => ({ kernelId, acpId })) : []
    },
    // Hermes turns sent and not yet answered by their own reply (persisted by the runtime as in-flight records).
    inflightGatewayPrompts() {
      return [...gatewayTurns].map(t => ({ kernelId: t.kernelId, acpId: t.entry.acpSessionId }))
    },
    // fn({ sessionId, acpSessionId }) runs synchronously when a stop record is created (a cancel, a turn still in
    // flight when the process died, shutdown) or released (the original turn's reply, acknowledgeStop).
    onStopChange(fn) {
      stopListeners.add(fn)
      return () => stopListeners.delete(fn)
    },
    // A stop the previous kernel persisted. The original prompt went with that kernel, so nothing here can confirm
    // it; hold it so this adapter refuses the kernel session too, until acknowledgeStop.
    holdRestoredStop({ sessionId, acpSessionId, cwd, mcpServers, reason = 'kernel-restart' }) {
      if (!gateway || !acpSessionId || sessionStops(sessionId).some(s => s.acpId === acpSessionId)) return
      const stop = trackStop(sessionId, { acpSessionId, cwd, mcpServers })
      // The previous kernel's prompt context and MCP bridge do not belong to a new run.
      stop.discarded = true
      holdGatewayStop(stop, reason)
    },
    pendingCancellation(sessionId) {
      const pending = sessionStops(sessionId)
      if (pending.length < 2) return pending[0]?.confirmed.promise || null
      return Promise.all(pending.map(s => s.confirmed.promise))
    },

    cancelActivePrompts,
    autoModeClassifierMetrics: () => autoModeMetrics.snapshot(),

    async dispose() {
      if (prompts.size || [...stops].some(stop => !stop.exited)) await cancelActivePrompts()
      disposed = true
      for (const abort of listWaits) abort.abort()
      wakeRetryWaiters()
      epochs.clear()
      earlyState.clear()
      for (const turn of prompts) releasePrompt(turn, 'abandoned')
      sessions.clear()
      byAcpId.clear()
      detached.clear()
      muted.clear()
      internalCaptures.clear()
      const gen = generation++
      const c = client
      client = null
      agentInfo = null
      agentCapabilities = null
      if (c && await c.dispose({ timeoutMs: m.timeouts.exitGraceMs }) !== false) finishProcessStops(gen, 'exited')
      if (restarting) { try { await restarting } catch {} }
    },
  }
  if (isDsh) {
    Object.defineProperties(adapter, {
      authFingerprint: { get: () => dshAuthFp, enumerable: true },
      catalogStale: { get: () => catalogStale, enumerable: true },
    })
    adapter.syncCatalog = syncCatalog
    adapter.setCatalogReprobe = fn => { catalogReprobe = typeof fn === 'function' ? fn : null }
  }
  // #229 handover primitives, used only by the follower (./follow.mjs).
  Object.assign(adapter, {
    /** This instance's installation was replaced: advertise nothing of it any more. */
    supersede() {
      retiring = true
      lastCatalog = null
      lastAcpCatalog = null
      wakeRetryWaiters()
    },
    isSuperseded() { return retiring },
    /**
     * Give up every session with nothing on the wire and no stop owed: `[kernelId, record]` pairs the next instance
     * adopts. `busy(kernelId)` lets the caller keep a session whose public call is still running. Nothing is sent to
     * the agent: its process is about to be stopped, and the session is resumed elsewhere by its ACP id.
     */
    releaseIdleSessions(busy = () => false) {
      const out = []
      const kept = sid => sessionStops(sid).length > 0 || busy(sid)
      for (const [sid, entry] of sessions) {
        if ((entry.prompting || 0) > 0 || kept(sid)) continue
        sessions.delete(sid)
        if (byAcpId.get(entry.acpSessionId) === sid) byAcpId.delete(entry.acpSessionId)
        muted.delete(entry.acpSessionId)
        internalCaptures.delete(entry.acpSessionId)
        earlyState.delete(entry.acpSessionId)
        out.push([sid, sessionRecord(entry)])
      }
      for (const [sid, record] of detached) {
        if (kept(sid)) continue
        detached.delete(sid)
        out.push([sid, { ...record }])
      }
      return out
    },
    /** Take over a session another instance gave up; it is restored on its next call (reattach). */
    adoptSession(sessionId, record) {
      const sid = String(sessionId)
      if (disposed || !record?.acpSessionId || sessions.has(sid) || detached.has(sid)) return false
      detached.set(sid, { ...record })
      return true
    },
    /** Nothing of this instance is on the wire: no start, open, request or turn, and no stop its process could still answer. */
    quiescent() {
      return !starting && !restarting && !opening && !pendingRpcs.size && !prompts.size && !activeSetModel
        && ![...stops].some(stop => !stop.exited)
    },
    /** No session, detached session or stop is left here: the instance can be dropped. */
    holdsNothing() {
      return !sessions.size && !detached.size && !stops.size
    },
    sessionCount() { return sessions.size + detached.size },
    stopCount() { return stops.size },
    /** Stop the process of a superseded instance. Stops it still holds stay on record (#130). */
    async retireProcess(reason) {
      if (!client || disposed) return false
      const task = restartClient(reason).finally(() => { if (restarting === task) restarting = null })
      restarting = task
      await task
      return true
    },
  })
  return adapter
}

function hermesProfileError(msg) {
  return Object.assign(new Error(msg), { code: 'HERMES_PROFILE_INVALID' })
}

// #141 Agent-level Hermes profile isolation router.
//   • Empty profile (default) routes straight to defaultAdapter, keeping inherited HERMES_HOME / active_profile
//     behaviour and zero extra processes.
//   • Non-empty profile resolves through resolveHermesAgentProfile (same rules as resolveHermesProfile / #133)
//     and runs in a dedicated child ACP adapter pinned to that profile's HERMES_HOME (plus `--profile default`
//     when explicitly selecting 'default' so sticky active_profile cannot override it).
//   • Invalid/missing profiles fail closed with HERMES_PROFILE_INVALID before spawning any process or opening
//     an empty ACP session; never silently falls back to the default profile.
//   • Each profile child keeps its own process, sessions, catalog reports (#127 profileId guard) and #137
//     upgrade-recycling lifecycle; checkHermesInstall() fans out without interrupting active sessions in other profiles.
function createHermesProfileRouter(opts) {
  const defaultAdapter = followingAdapter(opts)
  const baseManifest = opts.manifest
  const baseResolved = defaultAdapter.manifest
  const updateListeners = new Set()
  const stopListeners = new Set()
  const catalogListeners = new Set()
  const followListeners = new Set()
  const profileAdapters = new Map() // `${name}:${home}` -> { key, name, home, adapter }
  const sessionOwners = new Map() // kernelSessionId -> { key, name, home, adapter }
  const discardedSessions = new Set() // kernelSessionId discarded while stop still pending (or restored stop)
  let disposed = false

  const bindChild = child => {
    child.onUpdate(ev => {
      for (const fn of updateListeners) {
        try { fn(ev) } catch (err) { opts.log?.warn?.('[acp] update listener failed', { error: String(err?.message || err) }) }
      }
    })
    child.onStopChange(info => {
      let persisted = true
      for (const fn of stopListeners) {
        try {
          if (fn(info) === false) persisted = false
        } catch (err) {
          persisted = false
          opts.log?.warn?.('[acp] stop listener failed', { error: String(err?.message || err) })
        }
      }
      const sid = String(info?.sessionId || '')
      if (sid && discardedSessions.has(sid) && !child.hasSession(sid) && !child.pendingCancellation(sid)) {
        discardedSessions.delete(sid)
        if (sessionOwners.get(sid)?.adapter === child) sessionOwners.delete(sid)
      }
      return persisted
    })
    child.onHermesCatalog?.(report => {
      for (const fn of catalogListeners) {
        try { fn(report) } catch { opts.log?.warn?.('[acp] catalog listener failed') }
      }
    })
    child.onFollow?.(() => {
      for (const fn of followListeners) {
        try { fn(defaultAdapter.followStatus()) } catch { opts.log?.warn?.('[acp] follow listener failed') }
      }
    })
  }

  bindChild(defaultAdapter)

  const allAdapters = () => [defaultAdapter, ...[...profileAdapters.values()].map(p => p.adapter)]
  const ownerEntry = sessionId => sessionOwners.get(String(sessionId)) || null
  const ownerOf = sessionId => ownerEntry(sessionId)?.adapter || defaultAdapter

  function baseEnvForResolution() {
    const picked = {}
    if (baseResolved.envAllowlist) {
      for (const k of baseResolved.envAllowlist) if (process.env[k] !== undefined) picked[k] = process.env[k]
    }
    const configured = { ...picked, ...baseResolved.env, ...(opts.env || {}) }
    return baseResolved.envAllowlist ? configured : { ...process.env, ...configured }
  }

  function getOrCreateProfileEntry(resolved) {
    const key = `${resolved.name}:${resolved.home}`
    const existing = profileAdapters.get(key)
    if (existing) return existing
    const launchArgs = hermesProfileLaunchArgs(baseResolved.args, resolved.name)
    const childManifest = {
      ...baseManifest,
      launch: {
        ...(baseManifest?.launch || {}),
        command: baseManifest?.launch?.command ?? baseResolved.command,
        args: launchArgs,
      },
    }
    const childPrepareEnv = async () => {
      const base = typeof opts.prepareEnv === 'function' ? (await opts.prepareEnv()) || {} : {}
      return {
        ...base,
        env: { ...(base.env || {}), HERMES_HOME: resolved.home },
        isolation: { enabled: true, profile: resolved.name, hermesHome: resolved.home },
      }
    }
    const child = followingAdapter({
      ...opts,
      manifest: childManifest,
      env: { ...(opts.env || {}), HERMES_HOME: resolved.home },
      prepareEnv: childPrepareEnv,
    })
    bindChild(child)
    const entry = { key, name: resolved.name, home: resolved.home, adapter: child }
    profileAdapters.set(key, entry)
    return entry
  }

  function resolveTargetForSession(modelConfig, sessionCwd) {
    const requested = String(modelConfig?.profile ?? '').trim()
    if (!requested) {
      return { key: '', name: '', home: null, adapter: defaultAdapter }
    }
    const resolved = resolveHermesAgentProfile(requested, {
      env: baseEnvForResolution(),
      cwd: sessionCwd || opts.cwd || tmpdir(),
    })
    if (!resolved.valid || !resolved.home) {
      throw hermesProfileError(
        `HERMES_PROFILE_INVALID: Hermes profile "${requested}" 无效或不存在，已拒绝启动会话（不会回退到默认 profile）；请确认该 profile 已通过 hermes profile create 创建`,
      )
    }
    return getOrCreateProfileEntry(resolved)
  }

  return {
    id: defaultAdapter.id,
    manifest: defaultAdapter.manifest,
    get permission() { return defaultAdapter.permission },
    get mode() { return defaultAdapter.mode },
    get agentInfo() { return defaultAdapter.agentInfo },
    get agentCapabilities() { return defaultAdapter.agentCapabilities },
    get models() { return defaultAdapter.models },
    get catalogSeq() { return defaultAdapter.catalogSeq },
    onHermesCatalog(fn) {
      catalogListeners.add(fn)
      for (const child of allAdapters()) {
        if (!catalogListeners.has(fn)) break
        const off = child.onHermesCatalog?.(report => {
          if (!catalogListeners.has(fn)) return
          try { fn(report) } catch { opts.log?.warn?.('[acp] catalog listener failed') }
        })
        off?.()
      }
      return () => catalogListeners.delete(fn)
    },
    get isolation() { return defaultAdapter.isolation },
    get pid() { return defaultAdapter.pid },
    health: () => defaultAdapter.health(),
    onUpdate(fn) {
      updateListeners.add(fn)
      return () => updateListeners.delete(fn)
    },
    start: () => defaultAdapter.start(),
    detect: () => defaultAdapter.detect(),
    async createSession(params = {}) {
      if (disposed) throw new Error(`${defaultAdapter.id}: adapter disposed`)
      const kernelId = String(params.sessionId)
      const existing = ownerEntry(kernelId)
      if (!existing && defaultAdapter.pendingCancellation(kernelId)) {
        if (await defaultAdapter.waitForCancellation(kernelId) === 'abandoned') {
          throw new Error('上一回合尚未确认停止')
        }
      }
      const hasExplicitConfig = params.modelConfig != null && typeof params.modelConfig === 'object'
      let target
      if (existing && !hasExplicitConfig) {
        target = existing
      } else {
        target = resolveTargetForSession(params.modelConfig, params.cwd)
        if (existing && existing.key !== target.key) {
          throw hermesProfileError(
            `HERMES_PROFILE_INVALID: 会话 ${kernelId} 已绑定到 Hermes profile "${existing.name || 'default(inherited)'}"，不能在原会话切换到 "${target.name || 'default(inherited)'}"`,
          )
        }
      }
      const hadExisting = existing?.adapter === target.adapter
      discardedSessions.delete(kernelId)
      sessionOwners.set(kernelId, target)
      try {
        return await target.adapter.createSession(params)
      } catch (err) {
        if (!hadExisting && !target.adapter.hasSession(kernelId) && !target.adapter.pendingCancellation(kernelId)) {
          if (sessionOwners.get(kernelId)?.adapter === target.adapter) sessionOwners.delete(kernelId)
        }
        throw err
      }
    },
    setModel: (sessionId, optsArg) => ownerOf(sessionId).setModel(sessionId, optsArg),
    hasSession: sessionId => ownerOf(sessionId).hasSession(sessionId),
    getSessionLastActivity: sessionId => ownerOf(sessionId).getSessionLastActivity(sessionId),
    getSessionProcessInfo: sessionId => ownerOf(sessionId).getSessionProcessInfo?.(sessionId) ?? null,
    getSessionModel: sessionId => ownerOf(sessionId).getSessionModel(sessionId),
    compact: (sessionId, optsArg) => ownerOf(sessionId).compact(sessionId, optsArg),
    prompt: (sessionId, text) => ownerOf(sessionId).prompt(sessionId, text),
    checkKernelMcp: () => defaultAdapter.checkKernelMcp(),
    recordFailure: (err, stage) => defaultAdapter.recordFailure(err, stage),
    async discardSession(sessionId, optsArg) {
      const kernelId = String(sessionId)
      const owner = ownerOf(kernelId)
      const result = await owner.discardSession(sessionId, optsArg)
      if (!owner.hasSession(kernelId) && !owner.pendingCancellation(kernelId)) {
        discardedSessions.delete(kernelId)
        if (sessionOwners.get(kernelId)?.adapter === owner) sessionOwners.delete(kernelId)
      } else {
        discardedSessions.add(kernelId)
      }
      return result
    },
    cancel: (sessionId, optsArg) => ownerOf(sessionId).cancel(sessionId, optsArg),
    waitForCancellation: sessionId => ownerOf(sessionId).waitForCancellation(sessionId),
    acknowledgeStop(sessionId, optsArg) {
      const kernelId = String(sessionId)
      const owner = ownerOf(kernelId)
      const res = owner.acknowledgeStop(sessionId, optsArg)
      if (discardedSessions.has(kernelId) && !owner.hasSession(kernelId) && !owner.pendingCancellation(kernelId)) {
        discardedSessions.delete(kernelId)
        if (sessionOwners.get(kernelId)?.adapter === owner) sessionOwners.delete(kernelId)
      }
      return res
    },
    heldStops: sessionId => ownerOf(sessionId).heldStops(sessionId),
    get gateway() { return defaultAdapter.gateway },
    get usageScope() { return defaultAdapter.usageScope },
    getSessionUsageContext: sessionId => ownerOf(sessionId).getSessionUsageContext(sessionId),
    unconfirmedGatewayStops: () => allAdapters().flatMap(a => a.unconfirmedGatewayStops()),
    inflightGatewayPrompts: () => allAdapters().flatMap(a => a.inflightGatewayPrompts()),
    onStopChange(fn) {
      stopListeners.add(fn)
      return () => stopListeners.delete(fn)
    },
    holdRestoredStop(params) {
      const kernelId = String(params?.sessionId || '')
      const entry = ownerEntry(kernelId)
      if (entry && kernelId) discardedSessions.add(kernelId)
      return (entry?.adapter || defaultAdapter).holdRestoredStop(params)
    },
    pendingCancellation: sessionId => ownerOf(sessionId).pendingCancellation(sessionId),
    async cancelActivePrompts() {
      await Promise.allSettled(allAdapters().map(a => a.cancelActivePrompts()))
    },
    autoModeClassifierMetrics: () => sumAutoModeClassifierMetrics(allAdapters().map(a => a.autoModeClassifierMetrics?.())),
    // #229: every profile's adapter follows the same Hermes installation; each hands its own sessions over.
    checkInstall() {
      let changed = false
      for (const child of allAdapters()) if (child.checkInstall?.()) changed = true
      return changed
    },
    checkHermesInstall() { return this.checkInstall() },
    async verifyCurrentInstall() {
      let rotated = false
      for (const child of allAdapters()) {
        if (child !== defaultAdapter && child.checkInstall?.()) rotated = true
      }
      const res = await defaultAdapter.verifyCurrentInstall()
      return { ...res, rotated: Boolean(rotated || res.rotated) }
    },
    busySummary() {
      let calls = 0
      let stops = 0
      let drainingCalls = 0
      let drainingStops = 0
      for (const child of allAdapters()) {
        const s = child.busySummary?.()
        if (!s) continue
        calls += s.calls || 0
        stops += s.stops || 0
        drainingCalls += s.drainingCalls || 0
        drainingStops += s.drainingStops || 0
      }
      const totalCalls = calls + drainingCalls
      const totalStops = stops + drainingStops
      return { busy: totalCalls > 0 || totalStops > 0, calls, stops, drainingCalls, drainingStops, totalCalls, totalStops }
    },
    followStatus: () => defaultAdapter.followStatus(),
    onFollow(fn) {
      followListeners.add(fn)
      return () => followListeners.delete(fn)
    },
    async dispose() {
      disposed = true
      const list = allAdapters()
      profileAdapters.clear()
      sessionOwners.clear()
      discardedSessions.clear()
      await Promise.allSettled(list.map(a => a.dispose()))
    },
  }
}

// #229: every ACP adapter follows the installation on this host (./follow.mjs) around the single-process adapter.
const followingAdapter = opts => createFollowingAcpAdapter({ ...opts, createInstance: createSingleAcpAdapter, resolveManifest: resolveAcpManifest })

export function createAcpAdapter(opts = {}) {
  const m = resolveAcpManifest(opts?.manifest)
  const gateway = m.engine === 'hermes' || m.id === 'hermes-acp'
  if (!gateway) return followingAdapter(opts)
  return createHermesProfileRouter(opts)
}

// Both tool_call_update and request_permission.toolCall are sparse ToolCallUpdates.
// Keep only policy inputs, never the potentially large tool output or content.
// `streamedArgs` (#145, kimi notifications only): also keep the command parsed from the streamed arguments.
function mergePermissionToolCall(calls, update, start = false, streamedArgs = false) {
  const id = update.toolCallId
  if (typeof id !== 'string' || !id) return update
  const call = (!start && calls.get(id)) || { toolCallId: id }
  for (const key of ['kind', 'title', 'name', 'toolName', 'tool', 'rawInput', 'input', 'command']) {
    if (Object.hasOwn(update, key)) call[key] = update[key]
  }
  if (streamedArgs && Object.hasOwn(update, 'content')) {
    const command = streamedCommand(update.content)
    if (command === null) delete call.streamedCommand
    else call.streamedCommand = command
  }
  if (update.status === 'completed' || update.status === 'failed') calls.delete(id)
  else calls.set(id, call)
  return call
}

const STREAMED_ARGS_MAX = 64 * 1024

// kimi-acp sends no kind or input in request_permission.toolCall and only sends rawInput after the answer. Its
// tool_call_update before the request carries the accumulated argument JSON as the single text block of `content`
// (recorded kimi review sessions: 34 of 34 requests matched the later rawInput exactly). Returns the string `command`
// of a complete argument object; anything else returns null and drops the previous value (latest content wins).
function streamedCommand(content) {
  if (!Array.isArray(content) || content.length !== 1) return null
  const block = content[0]
  const text = block?.type === 'content' && block.content?.type === 'text' ? block.content.text : null
  if (typeof text !== 'string' || text.length > STREAMED_ARGS_MAX || !text.trimEnd().endsWith('}')) return null
  try {
    const args = JSON.parse(text)
    return args && typeof args === 'object' && !Array.isArray(args) && typeof args.command === 'string' ? args.command : null
  } catch {
    return null
  }
}

function normalizeExtractedModel(x, { valueKey = 'modelId', preserveExtra = false } = {}) {
  if (typeof x === 'string') {
    const id = x.trim()
    return id ? { id, name: id, contextWindow: undefined } : null
  }
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null
  const id = String(x[valueKey] || x.modelId || x.id || x.value || '').trim()
  if (!id) return null
  const rawMeta = x._meta && typeof x._meta === 'object' && !Array.isArray(x._meta) ? x._meta : null
  const totalContextTokens = rawMeta ? parseContextWindow(rawMeta.totalContextTokens) : undefined
  const contextWindow = totalContextTokens ?? parseContextWindow(x.contextWindow)
  const base = preserveExtra ? { ...x } : {}
  const reasoningEfforts = modelEfforts(x)
  const entry = {
    ...(reasoningEfforts.length ? { reasoningEfforts } : {}),
    ...base,
    id,
    name: String(x.name || id),
    description: String(x.description || ''),
    contextWindow,
  }
  if (totalContextTokens !== undefined) {
    entry._meta = { ...rawMeta, totalContextTokens }
  } else if (preserveExtra && rawMeta) {
    // Strip malformed/non-positive totalContextTokens instead of preserving bogus values.
    const cleanMeta = { ...rawMeta }
    delete cleanMeta.totalContextTokens
    if (Object.keys(cleanMeta).length > 0) entry._meta = cleanMeta
    else delete entry._meta
  } else {
    delete entry._meta
  }
  return entry
}

function mergeModelEntries(prev = [], next = []) {
  const prevList = Array.isArray(prev) ? prev : []
  const nextList = Array.isArray(next) ? next : []
  if (!nextList.length) return prevList
  if (!prevList.length) return nextList
  const prevWindows = new Map()
  for (const item of prevList) {
    if (!item || typeof item !== 'object') continue
    const id = String(item.id || '').trim()
    const win = parseContextWindow(item.contextWindow ?? item._meta?.totalContextTokens)
    if (id && win !== undefined) prevWindows.set(id, win)
  }
  return nextList.map(item => {
    if (!item || typeof item !== 'object') return item
    if (parseContextWindow(item.contextWindow) !== undefined) return item
    const inherited = prevWindows.get(String(item.id || '').trim())
    if (inherited === undefined) return item
    return {
      ...item,
      contextWindow: inherited,
      _meta: { ...(item._meta || {}), totalContextTokens: inherited },
    }
  })
}

export function extractSessionModelMeta(result, engine = '') {
  let models = []
  let currentModelId = ''
  if (Array.isArray(result?.models)) {
    models = result.models
      .map(x => normalizeExtractedModel(x, { valueKey: 'id', preserveExtra: true }))
      .filter(Boolean)
  } else if (result?.models && typeof result.models === 'object') {
    const avail = Array.isArray(result.models.availableModels) ? result.models.availableModels : []
    models = avail
      .map(x => normalizeExtractedModel(x, { valueKey: 'modelId' }))
      .filter(Boolean)
    currentModelId = String(result.models.currentModelId || '')
  }
  if (!models.length && result?._meta?.modelState && typeof result._meta.modelState === 'object') {
    const ms = result._meta.modelState
    const avail = Array.isArray(ms.availableModels) ? ms.availableModels : []
    models = avail
      .map(x => normalizeExtractedModel(x, { valueKey: 'modelId' }))
      .filter(Boolean)
    if (!currentModelId && ms.currentModelId) currentModelId = String(ms.currentModelId)
  }
  const configOptions = Array.isArray(result?.configOptions) ? result.configOptions : []
  const modelOpt = configOptions.find(o => o && (o.id === 'model' || o.category === 'model'))
  const baseModels = acpBaseModels(engine, modelOpt, models)
  if (baseModels) {
    models = baseModels
    currentModelId = modelOpt.currentValue || currentModelId
  }
  if (!currentModelId && modelOpt?.currentValue) currentModelId = String(modelOpt.currentValue)
  if (!models.length && Array.isArray(modelOpt?.options)) {
    models = flattenAcpConfigOptions(modelOpt.options)
      .map(o => normalizeExtractedModel(o, { valueKey: 'value' }))
      .filter(Boolean)
  }
  const effortOpt = configOptions.find(o => o && (o.id === 'reasoning_effort' || o.id === 'thought_level' || o.category === 'thought_level'))
  const currentEffort = effortOpt?.currentValue ? String(effortOpt.currentValue) : ''
  // Variant-based catalogs already resolved their per-model choices in acpBaseModels.
  const catalogModels = models
  if ((effortOpt || engine === 'hermes') && !baseModels) {
    const shared = normalizeEfforts(flattenAcpConfigOptions(effortOpt?.options))
    const byModel = new Map()
    for (const option of flattenAcpConfigOptions(modelOpt?.options)) {
      const levels = modelEfforts(option)
      if (levels.length) byModel.set(option.value, levels)
    }
    for (const model of models) {
      const levels = byModel.get(model.id)
      if (levels?.length && !modelEfforts(model).length) model.reasoningEfforts = levels
    }
    // Keep explicit choices distinct from the session view's inherited choices.
    if (shared.length) models = models.map(model => modelEfforts(model).length ? model : { ...model, reasoningEfforts: shared })
  }
  const currentContextWindow = resolveModelContextWindow(models, currentModelId)
  return { models, ...(engine === 'hermes' && { catalogModels }), currentModelId, currentEffort, configOptions, currentContextWindow }
}

// #132 Advertised picker choices and the (provider, model) pair each one is. A choice names its provider either in a
// field (catalog entries `{ id: 'p:m', provider: 'p' }`, src/harness/model-discovery.mjs) or in its label: Hermes
// lists the choice `p:m` as `<provider label> · m`, a named endpoint's as `m` (acp_adapter/model_catalog.py). A choice
// whose split cannot be read either way still counts as an exact value.
function modelChoices(choices) {
  const values = new Set()
  const pairs = new Map()
  for (const c of Array.isArray(choices) ? choices : []) {
    const obj = c && typeof c === 'object' && !Array.isArray(c) ? c : null
    const id = String(obj ? (obj.id ?? obj.modelId ?? obj.value ?? '') : (c ?? '')).trim()
    if (!id || id.startsWith('[')) continue
    values.add(id)
    if (!obj || pairs.has(id)) continue
    const field = String(obj.provider || '').trim()
    if (field && id.length > field.length + 1 && id.toLowerCase().startsWith(`${field.toLowerCase()}:`)) {
      pairs.set(id, { provider: id.slice(0, field.length), model: id.slice(field.length + 1) })
      continue
    }
    const name = String(obj.name || '').trim()
    const shown = name.includes(' · ') ? name.slice(name.lastIndexOf(' · ') + 3).trim() : name
    if (shown && shown.length < id.length - 1 && id.endsWith(`:${shown}`)) {
      pairs.set(id, { provider: id.slice(0, id.length - shown.length - 1), model: shown })
    }
  }
  return { values, pairs, providers: new Set([...pairs.values()].map(p => p.provider.toLowerCase())) }
}

// The longest provider of `known` that prefixes `text` followed by a colon, as written in `text`.
function confirmedPrefix(text, known, onlyCustom = false) {
  const lower = text.toLowerCase()
  let best = ''
  for (const p of known) {
    if (onlyCustom && !p.startsWith('custom:')) continue
    if (p.length > best.length && lower.startsWith(`${p}:`) && text.length > p.length + 1) best = p
  }
  return best ? text.slice(0, best.length) : ''
}

/**
 * #132 What a configured (provider, model) asks the engine for. Model ids may contain colons (an Ollama tag
 * `demo:7b`, a variant `vendor/x:free`), and Hermes reads `<provider>:<model>` only for a provider it knows
 * (hermes_cli/models.py parse_model_input; a named endpoint by the longest configured `custom:<name>`). A prefix is
 * therefore split off only when it is confirmed, and nothing is made up when it is not, in this order:
 *   1. the value, or the explicit pair spelled `provider:model`, is a picker choice that `choices` advertise with its
 *      own pair (`source: 'choice'`);
 *   2. a model in the reserved `custom:` family carries its own provider and overrides any field: the longest
 *      advertised `custom:<name>`; a provider field naming that same endpoint (`custom:<name>` or `<name>`); or the
 *      legacy `custom:<name>/<model>` once `custom:<name>` or `custom:<name>:<model>` is advertised. Unconfirmed, it
 *      stays whole: without `<name>` configured Hermes reads the rest as the model of the bare `custom` endpoint;
 *   3. the model starts with a provider an advertised pair names (the longest wins), overriding a stale field;
 *   4. the explicit provider field. A model that repeats it as `provider:` is a self-encoded value, and the field may
 *      be a guess from that very colon (set-topic-model took the first segment before #132), so it stays whole; the
 *      bare `custom` field splits `<name>/<model>` or `<name>:<model>` only for an advertised `custom:<name>`;
 *      otherwise the model stays exactly as written (`ollama` + `demo:7b`).
 * Without a provider the model stays whole (`source: 'bare'`), and the engine splits it (Hermes' picker). `choice` is
 * the advertised value the resolved target spells, when it spells one.
 * @returns {{ provider: string, model: string, displayId: string, source: 'choice'|'encoded'|'explicit'|'bare', choice: string }}
 */
export function resolveModelTarget({ provider = '', model = '' } = {}, { choices } = {}) {
  const prov = String(provider || '').trim()
  const mod = String(model || '').trim()
  if (!mod || mod.startsWith('[')) return { provider: prov, model: mod, displayId: prov && mod ? `${prov}:${mod}` : (mod || prov), source: prov ? 'explicit' : 'bare', choice: '' }
  const { values, pairs, providers } = modelChoices(choices)
  const out = (p, m, source) => {
    const displayId = p && m ? `${p}:${m}` : (m || p)
    return { provider: p, model: m, displayId, source, choice: values.has(displayId) ? displayId : '' }
  }
  for (const id of [mod, prov ? `${prov}:${mod}` : '']) {
    const pair = id ? pairs.get(id) : null
    if (pair) return out(pair.provider, pair.model, 'choice')
  }
  const lowerProv = prov.toLowerCase()
  if (/^custom:/i.test(mod)) {
    const named = confirmedPrefix(mod, providers, true)
    if (named) return out(named, mod.slice(named.length + 1), 'encoded')
    const legacy = /^custom:([^:/]+)([/:])(.+)$/i.exec(mod)
    if (legacy) {
      const [, name, sep, rest] = legacy
      const field = lowerProv.startsWith('custom:') ? lowerProv.slice('custom:'.length) : (lowerProv === 'custom' ? '' : lowerProv)
      if (field && field === name.toLowerCase()) return out(`custom:${name}`, rest, 'explicit')
      if (sep === '/' && (providers.has(`custom:${name.toLowerCase()}`) || values.has(`custom:${name}:${rest}`))) return out(`custom:${name}`, rest, 'encoded')
    }
    return out('', mod, 'bare')
  }
  const embedded = confirmedPrefix(mod, providers)
  if (embedded) return out(embedded, mod.slice(embedded.length + 1), 'encoded')
  if (!prov) return out('', mod, 'bare')
  if (mod.toLowerCase().startsWith(`${lowerProv}:`)) return out('', mod, 'bare')
  if (lowerProv === 'custom') {
    const named = confirmedPrefix(`custom:${mod}`, providers, true)
    if (named) return out(named, mod.slice(named.length - 'custom:'.length + 1), 'explicit')
    const slash = /^([^:/]+)\/(.+)$/.exec(mod)
    if (slash && (providers.has(`custom:${slash[1].toLowerCase()}`) || values.has(`custom:${slash[1]}:${slash[2]}`))) return out(`custom:${slash[1]}`, slash[2], 'explicit')
  }
  return out(prov, mod, 'explicit')
}

/** `resolveModelTarget` without its provenance: `{ provider, model, displayId }`. */
export function normalizeModelTarget(target = {}, options = {}) {
  const { provider, model, displayId } = resolveModelTarget(target, options)
  return { provider, model, displayId }
}

function parseModelReplyText(replyText) {
  const text = String(replyText || '').trim()
  const modelMatch = /(?:Model switched to|Current model)\s*:\s*([^\r\n]+)/i.exec(text)
  const providerMatch = /Provider\s*:\s*([^\r\n]+)/i.exec(text)
  const model = modelMatch ? modelMatch[1].trim() : ''
  const provider = providerMatch ? providerMatch[1].trim() : ''
  const combined = provider && model ? `${provider}:${model}` : model
  const rejected = !modelMatch && /\b(model[_ ]?rejected|cannot switch|not applied|cancelled|refused|unknown model|not found|invalid|unsupported|failed|error)\b/i.test(text)
  return { model, provider, combined, rejected }
}

/**
 * Whether an engine's model readback is the target. #132: the target is resolved as resolveModelTarget does (with the
 * same advertised `choices`), so `ollama` + `demo:7b` is matched by `ollama:demo:7b` and not by another provider's
 * `demo:7b`. Providers compare case-insensitively, and only `ollama` and `custom:ollama` are one provider (Hermes'
 * acp_adapter/model_catalog.py _semantic_provider): any other named `custom:<x>` is a different provider from the
 * canonical `<x>`. A bare target (no provider) matches whichever provider the engine resolved it on.
 */
export function modelMatchesTarget(actualModelId, target, { choices } = {}) {
  const actual = String(actualModelId || '').trim()
  const t = resolveModelTarget(target || {}, { choices })
  if (!actual || !t.model) return false
  if (t.choice && actual === t.choice) return true
  if (!t.provider) return actual === t.model || actual.endsWith(`:${t.model}`)
  if (actual === `${t.provider}:${t.model}` || actual === `${t.provider}/${t.model}`) return true
  const semantic = p => { const v = String(p || '').trim().toLowerCase(); return v === 'custom:ollama' ? 'ollama' : v }
  const same = p => semantic(p) === semantic(t.provider)
  const read = resolveModelTarget({ model: actual }, { choices })
  if (read.provider && read.model === t.model && same(read.provider)) return true
  for (const sep of [':', '/']) {
    if (actual.length > t.model.length + 1 && actual.endsWith(`${sep}${t.model}`) && same(actual.slice(0, actual.length - t.model.length - 1))) return true
  }
  return false
}

function isCodexModelRejection(text) {
  return /^(?:[^\n]{0,12}Model [^\n]{1,400}not found\.[^\n]*\n+)?The ['"`]?[a-z0-9._:/[\]-]+['"`]? model is not supported when using Codex with a ChatGPT account\.?$/i.test(String(text || '').trim())
}

// #91 turn tail. `hermes acp` (GatewayACPAgent) answers a turn the upstream model failed with
//   {code: <JSON-RPC INTERNAL_ERROR>, message:"Internal error", data:{details:"admitted_turn_failed"}}
// and puts the provider's own words ("Provider said: HTTP 429: …") only in an agent_message_chunk of the same turn,
// right before that error (evidence/k91/wire). We keep the text of the turn's LAST agent message, and only when no
// tool activity followed it: an earlier message (a reply that merely talks about rate limits, then a tool call that
// crashes) is dropped as soon as a tool call or a new message id arrives, so it can never relabel a later failure.
export const TURN_TAIL_MAX_CHARS = 2000
export function newTurnTail() { return { messageId: null, text: '', usedTool: false } }
export function trackTurnTail(tail, kind, update) {
  if (!tail) return
  if (kind === 'tool_call' || kind === 'tool_call_update') { tail.usedTool = true; tail.messageId = null; tail.text = ''; return }
  if (kind !== 'agent_message_chunk' || update?.content?.type !== 'text' || !update.content.text) return
  const id = update.messageId === undefined || update.messageId === null ? '' : String(update.messageId)
  if (tail.messageId !== id) { tail.messageId = id; tail.text = '' }
  tail.text = (tail.text + String(update.content.text)).slice(-TURN_TAIL_MAX_CHARS)
}
// Attach the tail to a JSON-RPC error answered by the agent (numeric code). The error itself (code, message, data)
// is left exactly as received; `turnTail` is an extra field the failure classifier reads.
export function attachTurnTail(err, tail) {
  if (!err || typeof err !== 'object' || typeof err.code !== 'number') return err
  const text = String(tail?.text || '').trim()
  if (text && err.turnTail === undefined) err.turnTail = text
  return err
}
