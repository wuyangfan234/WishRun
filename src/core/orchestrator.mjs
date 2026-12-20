// Core multi-agent orchestration engine for infinite-code (zero Studio coupling).
// Drives serial topic conversations, concurrent-capped isolated Git worktree builds,
// deterministic test gates, cross-engine independent reviews, branch merges,
// model failover with cooldowns, wall-clock schedules, retention cleanup, and workbench RPCs.
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { resolveAttachmentFilePath } from '../attachments.mjs'; import { isSensitiveLocalPath, materializeLocalImagesInMarkdown } from '../local-files.mjs'
import { ERROR_CODES } from '../shared/errors.mjs'
import { deliverableBaseDir } from '../shared/local-file-kinds.mjs'; import { buildStateDelta, readStateDeltaRequest } from '../shared/state-delta.mjs' // #188
import {
  collectModelWindowsMap,
  evaluateContextThreshold,
  parseContextUsed,
  parseContextWindow,
  resolveModelContextWindow,
} from '../shared/context-window.mjs'
import { classifyHarnessFailure, extractProviderErrorExcerpt } from '../shared/failure-classifier.mjs'
import { DEFAULT_FIRST_RESPONSE_TIMEOUT_MS, DEFAULT_TEST_GATE_TIMEOUT_SEC, RUN_TIMEOUT_MS, clampTestGateTimeoutSec } from '../shared/limits.mjs'
import { distillProvisionalTitle, isDefaultTopicTitle } from './title-generator.mjs'
import { buildReplyLengthMeta } from '../shared/reply-length.mjs'; import { createRunLogTap } from './run-log-tap.mjs' // #55
import { effortFailure, effortValue, formatEffortLabel } from '../shared/reasoning-effort.mjs'
import { VERSION } from '../shared/version.mjs'; import { BRAND_NAME } from '../shared/brand.mjs'
import { isReadOnlySession, normalizeModelTarget } from '../harness/acp/adapter.mjs'
import { harnessStatus, clearHarnessVersionCache } from '../harness/status.mjs'
import { createHarnessUpdateService } from '../harness/update-service.mjs'
import { cliCompanionVersionTarget, cliVersionTarget, refreshCliVersions, requestCliVersion } from '../harness/cli-version.mjs'
import { createHarnessDiscoveryService, dedupeModels, discoveryStrategy, normalizeDiscoveredModel, probeDirectory } from '../harness/model-discovery.mjs'
import { UNCONFIRMED_STOP_HINT, UNCONFIRMED_TOPIC_STOP_HINT, acpStopFailure, applyModelConfig, unconfirmedStopText } from '../session-runtime.mjs'
import { resolveMemoryHomeBudget } from '../shared/memory-budget.mjs'
import { isAllowedWorktreeAssetPath } from '../attachments.mjs'
import { USAGE_SCOPES, extractBillableUsage, prepareUsageCycleState, reconcileRunUsage, resolveUsageScope } from '../shared/usage-accounting.mjs'
import { openCoreDb } from './db.mjs'
import {
  CARD_KINDS,
  CARD_STATUSES,
  appendPlanCritiqueSection,
  buildAutoDeliveryCardSpec,
  buildAutoMergedSummaryCardSpec,
  buildAutoPlanCardSpec,
  buildCompatQuestionFromCard,
  buildDeliverySnapshot,
  buildPlanCritiquePrompt,
  buildRepoAssetUrl,
  cardAlreadyClosedError,
  cardForbiddenError,
  cardNotFoundError,
  cardSchemaError,
  cardStaleOfferError,
  discoverWorktreeEvidenceImages,
  extractUiChangedPaths,
  isExtendedDecisionCard,
  mergeAutoVisualEvidence,
  normalizeCardEvidence,
  normalizeCardInput,
  validateDecisionResolution,
} from './cards.mjs'
import { createWebhookNotifier } from './webhook-notify.mjs'
import { DEFAULT_LOG_ROTATE_BYTES } from './log-retention.mjs'
import { compactHygieneReport, createHygieneService } from './hygiene.mjs'
import {
  MAX_CHARTER_CHARS,
  MAX_CLONE_ROOT_CHARS,
  MAX_DELIVERABLE_TEXT_CHARS,
  MAX_LAST_ERROR_CHARS,
  MAX_TAGS,
  MAX_TIMELINE_EVENT_CHARS,
  MAX_TODO_PROGRESS_CHARS,
  MAX_TOPIC_MESSAGES_IN_VIEW,
  MAX_QUEUED_ITEMS_IN_VIEW,
  MAX_QUEUED_TEXT_CHARS,
  MAX_TOPIC_MESSAGE_CHARS,
  assertMaxLength,
  clampTags,
  clampText,
  fitSnapshotBudget, SNAPSHOT_BUDGET, byteLen,
  fitTodoDetail,
  todoCardStub,
} from './diff-budget.mjs'
import {
  QUOTA_COOLDOWN_CATEGORY,
  agentCooldownMs,
  classifyModelFailure,
  createWrappedFailureProber,
  describeStartPick,
  detectModelFamily,
  formatConfigLabel,
  formatShanghaiTime,
  normalizeModelConfigs,
  pickStartConfig,
  quotaGateStatus,
  matchQuotaProvidersForAgent,
  quotaExhaustionFromProviders,
  mergeTriedConfigIds,
  selectNextFallbackConfig,
} from './failover.mjs'
import { runDeterministicTestGate } from './gate-runner.mjs'
import {
  bootstrapWorktreeDependencies,
  captureWorktreeSnapshot,
  cloneGithubRepo,
  commitWorktreeChanges,
  compactBaseBranchDrift,
  ensureWorktree,
  inspectBaseBranchDrift,
  inspectIncrementalReviewHandoff,
  inspectProjectRepoReadOnly,
  inspectRepo,
  listProjectBranches,
  listProjectCommits,
  listProjectTree,
  mergeWorktreeBranch,
  parseGithubRepoInput,
  readBranchTip,
  readChangedPathsBetweenCommits,
  readProjectCommitDiff,
  readProjectFile,
  readReviewBinding,
  removeWorktree,
  reviewBindingProblem,
  searchProjectFiles,
} from './git-engine.mjs'
import { registerNativeMcpTools } from './mcp-tools.mjs'
import {
  REVIEW_SUMMARY_CHARS,
  REWORK_STREAK_THRESHOLD,
  buildAutomatedWakePrompt,
  buildChiefCarryPack,
  buildChiefInstructions,
  buildChiefRulesUpdateNotice,
  buildDocumentDeltaNotice,
  buildMemoryDeltaNotice,
  buildReplyDisciplineReminder,
  buildFollowUpPrompt,
  buildReviewPrompt,
  buildWorkerPrompt,
  computeChiefInstructionsKey,
  formatReviewSummaryTruncationNote,
  parseReviewVerdict,
} from './prompts.mjs'
import {
  buildKnownDocumentMap,
  computeDocumentDelta,
  documentInReadScope,
} from './document-index.mjs'
import {
  buildKnownMemoryMap,
  buildTidyUpPrompt,
  computeMemoryDelta,
  formatActiveWorkSnapshot,
  normalizeTodoProgress,
  snapshotMemoriesForTidy,
  validateTidyUpOps,
} from './memory-ops.mjs'
import {
  automaticQuotaProviders, DEFAULT_QUOTA_PROVIDERS,
  quotaCredentialFlags,
  mergeQuotaProbeResult,
  probeAllQuotaProviders,
  probeSingleQuotaProvider,
  summarizeLocalTokenUsage,
} from './quota-engine.mjs'
import { assertScheduleTarget, computeNextRunAt, createScheduleRunner, MAX_SCHEDULES, normalizeScheduleInput } from './schedule-engine.mjs'
import {
  listTeamSkills,
  listWorktreeSkills, collectSelfServeContext, createSkillLibrary,
  skillsChangedBetween,
  skillsMergedTimelineText,
} from './skill-ledger.mjs'
import { canTransition, isTerminalPhase, TODO_PHASES, transitionPhase } from './state-machine.mjs'
import {
  isCodeKind,
  isDeployKind,
  isNoCodeKind,
  isOpsKind,
  isTextDeliverableKind,
  judgeTextDeliverable,
  normalizeTodoKind,
} from './text-deliverable.mjs'
import {
  captureWorkspaceDelivery,
  captureWorkspaceManifest,
  ensureTopicWorkspace,
  topicWorkspace,
  describeWorkspaceDelivery,
  detectTestCommand,
  ensureAdhocWorkspace,
  ensureWorkspaceBaseline,
  ensureWorkspaceDir,
  isWorkspaceProject,
  readWorkspaceBaseline,
  removeWorkspaceBaseline,
  safeFolderName,
} from './project-setup.mjs'
import { listGithubRepos } from './github-cli.mjs'
import { topicLocatorFields } from '../shared/topic-code.mjs'
import { isInsideStudioPlugins } from '../config.mjs'

export { applyModelConfig }
export const MCP_SERVER_NAME = 'infinite-code'

// An agent can serve in different roles. The active session role takes precedence over its team role.
export function isReadOnlyAgent(agent, config, sessionRole) {
  return isReadOnlySession(sessionRole, config, agent?.role === 'reviewer')
}

const sessionReadOnly = (rt, sessionId) => Boolean(rt.getSessionContext?.(sessionId)?.readOnly)

export const STALL_HEARTBEAT_EVENTS = Object.freeze([
  'status.update',
  'thinking.delta',
  'transport.connected',
  'transport.disconnected',
])
const STALL_HEARTBEAT_SET = new Set(STALL_HEARTBEAT_EVENTS)
const STALL_UNKNOWN_HEAL_MS = 3 * 60 * 1000
const STALL_TOOL_HEAL_FACTOR = 2
// Topic fault events: their payloads carry the topic number (topicNumber / topicCode) and each one is also written to
// the kernel log with it, so a failure in the log or a notification can be traced back to its topic.
const TOPIC_FAULT_EVENTS = new Set([
  'core.topic.run.failed',
  'core.topic.stall.warn',
  'core.topic.stall.healed',
  'core.topic.compact.failed',
  'core.topic.auto_compact.failed',
])
// Opt-in automatic compaction of a Chief topic: one attempt per engine session per window, whatever the outcome.
const AUTO_COMPACT_COOLDOWN_MS = 10 * 60 * 1000

function isStallHeartbeat(type) {
  const bare = String(type || '').replace(/^(chat|group)\./, '')
  return STALL_HEARTBEAT_SET.has(bare) || bare.startsWith('transport.')
}

// How long a run has been waiting for its first output, for the zero-output fast-fail. Counted from the moment the
// runtime sent session/prompt (prompt_started_at), not from the kernel's launch: a slow session/new (MCP start-up)
// or model selection is not a silent model. While the runtime still reports run_phase 'initializing' this returns
// -1 (never times out; those requests are bounded by the adapter's sessionNewMs / initializeMs, and silence by the
// stall watchdog). A runtime without these fields keeps the previous launch-time clock.
function zeroOutputElapsedMs(sess, entry, now) {
  if (sess?.run_phase === 'initializing') return -1
  const promptAt = sess?.run_phase === 'prompting' ? Number(sess.prompt_started_at) || 0 : 0
  return Math.max(0, now - (promptAt || Number(entry?.startedAt || entry?.lastActivityAt || 0)))
}

function stripAcpSuffix(name) {
  return String(name || '').trim().replace(/-acp$/i, '')
}

function makeRpcError(message, codeValue, status = 400) {
  const err = new Error(message)
  err.code = codeValue
  err.status = status
  return err
}

export function createOrchestrator({
  dataDir,
  workspaceDir = process.cwd(),
  runtime = null,
  bridge = null,
  registry = null,
  adapters = null,
  defaultHarness = 'hermes-acp',
  emitEvent = () => {},
  doctorFn = null,
  faults = null,
  log = console,
  schedulePollMs = 0,
  watchdogPollMs = 0,
  stallStopTimeoutMs = 5000,
  firstResponseTimeoutMs = undefined,
  hermesErrorLogPath = '',
  clock = () => Date.now(),
  notificationSleep,
  testGateTimeoutMs = undefined,
  // #52: reconcile building/reviewing/merging cards left by a previous process (once, at init), then drain the
  // build queue. drainOnStartup=false keeps queued cards waiting (no engine attached / one-shot --rpc process).
  startupRecovery = true,
  drainOnStartup = true,
  // #75: optional automatic lift of a quota pause. Called as quotaProbe({ agent, pause }) and must resolve to
  // { recovered: boolean, detail: string }. Default: probeAllQuotaProviders on the providers matching the agent's
  // harnesses (see defaultQuotaProbe). Only used when settings.quotaAutoResume is on.
  quotaProbe = null,
  // #91: ground-truth probe for a run that failed with a wrapper code (JSON-RPC INTERNAL_ERROR, ACP_EXIT …) and no quota diagnosis. Called as
  // quotaExhaustionProbe({ agent, failure }) → { exhausted: boolean, detail }; bounded per agent by
  // wrappedFailureProbe ({ limit, windowMs, timeoutMs }, default 3 / 10 min / 10 s). Default: defaultQuotaExhaustionProbe.
  quotaExhaustionProbe = null,
  wrappedFailureProbe = {},
  // #59: kernel log directory (<KERNEL_HOME>/logs) for the capacity view and the daily size-based rotation; '' = none.
  logDir = '',
  logRotateBytes = DEFAULT_LOG_ROTATE_BYTES,
  harnessAutoProbe = false,
  discoverHarnessFn = undefined,
  // #150 hygiene roots beyond the data dir: { tempRoots, reportRoots, backupDirs, startupDelayMs } (main.mjs fills
  // them for a production layout; tests pass their own temp dirs). startupDelayMs < 0 / absent = no startup sweep.
  hygiene = null,
  // #133 Host environment and home for local discovery: the Hermes profile selection shared by the model catalog,
  // quota/credential reads and Hermes error hints. Absent = process.env / os.homedir().
  discoveryEnv = undefined,
  discoveryHome = undefined,
  // #229 Interval of the discovery watch (commands, credentials, local installations). Absent = the service's 20 s.
  harnessWatchIntervalMs = undefined,
  // #242 Test/override hooks for harness update checks & official update execution.
  harnessUpdateFetch = undefined,
  harnessUpdateExec = undefined,
  harnessUpdateTimeoutMs = undefined,
  // Kernel-side automatic compaction of a Chief topic at contextWarnPercent (see autoCompactTopic). Off by default:
  // with it off nothing compacts automatically and messages are handled exactly as before. main.mjs turns it on with
  // INFINITE_CODE_AUTO_COMPACT=1.
  autoCompact = false,
  autoCompactCooldownMs = AUTO_COMPACT_COOLDOWN_MS,
} = {}) {
  if (!dataDir) throw new Error('createOrchestrator: dataDir is required')
  const db = openCoreDb({ dataDir, workspaceDir, defaultHarness })
  if (db.runLogMigration.error) log?.warn?.('[core] run-log rows not moved to todo_run_log, retried at the next start', db.runLogMigration)
  else if (db.runLogMigration.cards) log?.info?.('[core] run-log rows moved to todo_run_log', db.runLogMigration)
  const notifications = createWebhookNotifier({ db, clock, sleep: notificationSleep, log })
  runtime?.setColdPromptProvider?.(({ sessionId, role, projectId, agentId }) => {
    const todo = db.getTodoBySessionId(sessionId)
    const topic = db.getTopicBySessionId(sessionId)
    const execTopic = !todo && !topic && role === 'executor' ? db.getExecutorTopic(sessionId) : null
    const isExecutor = role === 'executor' || Boolean(execTopic)
    const resolvedProjectId = isExecutor ? '' : (todo?.projectId || topic?.projectId || projectId || '')
    const resolvedTopicId = todo?.topicId || topic?.id || execTopic?.id || ''
    const cardAgent = todo?.reviewSessionId === sessionId ? todo.reviewerAgentId : todo?.agentId
    const parts = []
    if (db.getSettings().memoryEnabled) {
      const memText = db.selectMemoryHome({
        projectId: resolvedProjectId,
        agentId: cardAgent || topic?.chiefAgentId || agentId,
        chief: role === 'chief',
      }).text
      if (memText) parts.push(memText)
    }
    const docText = db.selectDocumentIndex({
      projectId: resolvedProjectId,
      topicId: resolvedTopicId,
      todoId: todo?.id || '',
      chief: role === 'chief' || Boolean(topic),
      executor: isExecutor,
    }).text
    if (docText) parts.push(docText)
    return parts.join('\n\n')
  })
  const worktreesRoot = join(dataDir, 'worktrees')
  const abortController = new AbortController()
  // #161 Tracks per-harness adapter model snapshots superseded by a fresher authoritative/local discovery,
  // preventing stale `adapter.models` from resurrecting removed rows in `getModelCatalog` or `harnessStatus`.
  const supersededAdapterCatalog = new Map()
  const adapterModelsSig = models => Array.isArray(models)
    ? models.map(m => (typeof m === 'string' ? m : String(m?.id || m?.modelId || m?.value || ''))).filter(Boolean).join('\0')
    : ''
  function markAdapterCatalogSuperseded(harnessId) {
    const manifest = registry?.get?.(harnessId)
    const engine = manifest?._meta?.['infinite-code']?.engine || stripAcpSuffix(harnessId)
    const adp = adapterForEngine(engine)
    if (!adp || adp.onHermesCatalog) return
    const seq = typeof adp.catalogSeq === 'number' ? adp.catalogSeq : null
    supersededAdapterCatalog.set(harnessId, { seq, sig: adapterModelsSig(adp.models) })
  }
  function isAdapterCatalogSuperseded(harnessId, adp) {
    if (!adp || adp.onHermesCatalog) return false
    const mark = supersededAdapterCatalog.get(harnessId)
    if (!mark) return false
    if (mark.seq !== null && typeof adp.catalogSeq === 'number') return adp.catalogSeq === mark.seq
    return adapterModelsSig(adp.models) === mark.sig
  }
  async function syncDshAdapterCatalog(entry) {
    const adp = adapterForEngine('dsh')
    if (!adp || typeof adp.syncCatalog !== 'function' || !entry || entry.configFailed) return null
    if (['error', 'not-installed', 'needs-auth'].includes(entry.state)) return null
    try {
      const res = await adp.syncCatalog({
        models: entry.models || [],
        authFingerprint: entry.authFingerprint || '',
        stage: entry.stage || '',
        localProviders: entry.localProviders || [],
        configFailed: Boolean(entry.configFailed),
      })
      if (res?.stale) markAdapterCatalogSuperseded('dsh-acp')
      return res
    } catch (err) {
      log?.warn?.('[core] dsh catalog sync failed', { error: String(err?.message || err) })
      return null
    }
  }
  // #229 Each ACP adapter compares the installation this host resolves to now with the one its process runs, and
  // moves to the new one when they differ (src/harness/acp/follow.mjs). The adapter does this itself before every
  // call that starts work; here it is asked on the discovery watch tick, when discovery sees a change and on a manual
  // refresh, so an idle harness follows a local upgrade too. `target` = harness id or engine ('' = all).
  function checkLocalInstalls(target = '') {
    const want = String(target || '')
    const seen = new Set()
    const ask = adp => {
      if (!adp || seen.has(adp) || typeof adp.checkInstall !== 'function') return
      seen.add(adp)
      try { adp.checkInstall() } catch (err) { log?.warn?.('[core] local install check failed', { error: String(err?.message || err) }) }
    }
    const list = typeof registry?.list === 'function' ? registry.list() : []
    for (const m of list) {
      const engine = m._meta?.['infinite-code']?.engine || stripAcpSuffix(m.id)
      if (!want || want === m.id || want === engine) ask(adapterForEngine(engine))
    }
    if (!list.length && adapters) {
      for (const adp of adapters instanceof Map ? adapters.values() : Object.values(adapters)) ask(adp)
    }
  }
  const discovery = createHarnessDiscoveryService({
    dataDir,
    registry,
    workspaceDir,
    log,
    clock,
    env: discoveryEnv,
    home: discoveryHome,
    enabled: Boolean(harnessAutoProbe && adapters && registry),
    ...(typeof discoverHarnessFn === 'function' ? { discoverFn: discoverHarnessFn } : {}),
    ...(Number.isFinite(harnessWatchIntervalMs) ? { watchIntervalMs: harnessWatchIntervalMs } : {}),
    onPoll: () => { if (!shuttingDown) checkLocalInstalls() },
    onChange: ({ harnessId, entry, source } = {}) => {
      checkLocalInstalls(harnessId)
      if (source === 'probe' && entry && ((entry.stage === 'discovery' && entry.models?.length > 0)
        || (harnessId === 'dsh-acp' && entry.stage === 'local' && !entry.configFailed))) {
        markAdapterCatalogSuperseded(harnessId)
      }
      if (source === 'probe' && harnessId === 'dsh-acp' && entry && !entry.configFailed) {
        void syncDshAdapterCatalog(entry)
      }
      if (!shuttingDown && source === 'probe' && entry && (entry.state === 'available' || entry.stage === 'preview')) {
        const m = registry?.get?.(harnessId)
        const engine = m?._meta?.['infinite-code']?.engine || stripAcpSuffix(harnessId)
        const adp = adapterForEngine(engine)
        const fs = typeof adp?.followStatus === 'function' ? adp.followStatus() : null
        if (fs?.preflight?.state === 'failed'
          && (!entry.installId || !fs.identity || entry.installId.startsWith(fs.identity))
          && typeof adp.start === 'function') {
          void Promise.resolve(adp.start()).catch(() => {
            if (!shuttingDown) {
              try { emit('core.harnesses.updated', { harnessId: String(harnessId || ''), harnesses: listAvailableHarnesses() }) } catch {}
            }
          })
        }
      }
      try {
        emit('core.harnesses.updated', { harnessId: String(harnessId || ''), harnesses: listAvailableHarnesses() })
      } catch {}
    },
  })

  // #242 Manual one-click engine update service: official version checks, per-engine lock & in-flight turn guard,
  // post-update #229 follow switching & preflight verdict, restart-safe state persistence (never leaves 'updating').
  function engineForRunRecord(rec) {
    if (!rec) return ''
    const sess = rec.sessionId ? runtime?.getSession?.(rec.sessionId) : null
    if (sess?.agent) return String(sess.agent)
    const agent = rec.agentId ? db.getAgent(rec.agentId) : null
    const cfg = rec.configId && Array.isArray(agent?.modelConfigs)
      ? agent.modelConfigs.find(c => c.id === rec.configId)
      : agent?.modelConfigs?.[0]
    return resolveRuntimeEngine(cfg?.harness || agent?.harness)
  }

  function checkEngineBusyForUpdate(manifest, adapter) {
    const engine = manifest._meta?.['infinite-code']?.engine || stripAcpSuffix(manifest.id)
    let topicRuns = 0
    let buildRuns = 0
    let reviewRuns = 0
    for (const r of activeTopicRuns.values()) if (engineForRunRecord(r) === engine) topicRuns += 1
    for (const r of activeBuilds.values()) if (engineForRunRecord(r) === engine) buildRuns += 1
    for (const r of activeReviews.values()) if (engineForRunRecord(r) === engine) reviewRuns += 1
    const maintenanceKind = `probe:${manifest.id}`
    const probeActive = Boolean(probesStarting.has(maintenanceKind))
    const heldProbe = Boolean(heldMaintenanceTurn(maintenanceKind))
    const adpBusy = typeof adapter?.busySummary === 'function'
      ? adapter.busySummary()
      : { busy: false, calls: 0, stops: 0, drainingCalls: 0, drainingStops: 0, totalCalls: 0, totalStops: 0 }
    const activeRuns = topicRuns + buildRuns + reviewRuns + (probeActive ? 1 : 0)
    const busy = activeRuns > 0 || heldProbe || Boolean(adpBusy.busy)
    if (!busy) {
      return { busy: false, topicRuns: 0, buildRuns: 0, reviewRuns: 0, probeActive: false, heldProbe: false, adapterCalls: 0, adapterStops: 0, reason: '' }
    }
    const parts = []
    if (topicRuns > 0) parts.push(`${topicRuns} 个话题回合`)
    if (buildRuns > 0) parts.push(`${buildRuns} 个构建任务`)
    if (reviewRuns > 0) parts.push(`${reviewRuns} 个审查任务`)
    if (probeActive) parts.push('1 个连接检测')
    if (heldProbe) parts.push('1 个未确认停止的检测回合')
    if (adpBusy.totalCalls > 0 && activeRuns === 0) parts.push(`${adpBusy.totalCalls} 个在飞引擎调用`)
    if (adpBusy.totalStops > 0) parts.push(`${adpBusy.totalStops} 个待确认停止`)
    if (adpBusy.drainingCalls > 0) parts.push(`${adpBusy.drainingCalls} 个旧版本收尾调用`)
    return {
      busy: true,
      topicRuns,
      buildRuns,
      reviewRuns,
      probeActive,
      heldProbe,
      adapterCalls: adpBusy.totalCalls || 0,
      adapterStops: adpBusy.totalStops || 0,
      reason: `引擎 ${manifest.name || manifest.id} 当前有活跃任务（${parts.join('、')}），为避免打断在飞回合，请等待结束后再更新`,
    }
  }

  const harnessUpdater = createHarnessUpdateService({
    dataDir,
    registry,
    getAdapter: engine => adapterForEngine(engine),
    noEngine: !adapters,
    env: discoveryEnv,
    home: discoveryHome,
    clock,
    log,
    ...(typeof harnessUpdateFetch === 'function' ? { fetchImpl: harnessUpdateFetch } : {}),
    ...(typeof harnessUpdateExec === 'function' ? { execImpl: harnessUpdateExec } : {}),
    ...(Number.isFinite(harnessUpdateTimeoutMs) ? { commandTimeoutMs: harnessUpdateTimeoutMs } : {}),
    checkBusy: checkEngineBusyForUpdate,
    onChange: harnessId => {
      if (shuttingDown) return
      try { emit('core.harnesses.updated', { harnessId: String(harnessId || ''), harnesses: listAvailableHarnesses() }) } catch {}
    },
    onPostUpdateSuccess: harnessId => {
      if (shuttingDown) return
      if (harnessAutoProbe && adapters) void Promise.resolve(discovery.refreshOne(harnessId, { revalidate: true })).catch(() => {})
    },
    onLockReleased: () => {
      if (shuttingDown) return
      void drainTodoQueue().catch(() => {})
    },
  })
  // Runtime tracking maps (all keyed by entity id or run id)
  const rawCumulativeUsageStates = new Map() // defense-in-depth for raw un-reconciled cumulative usage events
  const activeTopicRuns = new Map() // topicId -> { runId, sessionId, agentId, configId, text, dispatchId }
  const activeBuilds = new Map() // todoId -> { runId, sessionId, agentId, configId, withPlan, instructions, dispatchId }
  const activeReviews = new Map() // todoId -> { runId, sessionId, agentId, configId, targetHeadSha, dispatchId }
  const activePlanCritiques = new Map() // sessionId -> { cardId, todoId, topicId, reviewerAgentId, reviewerName, focus, startedAt } (#255)
  const activeGates = new Map() // todoId -> { ac, startedAt, timeoutMs, sessionId, runId }
  // Synchronous pre-await slot reservations preventing parallel startBuild / runIndependentReview TOCTOU races.
  const reservingBuilds = new Set()
  const reservingReviews = new Map() // todoId -> active concurrent launch count
  // A cancel can arrive before rt.run, while Git or the skill inventory is still being read.
  // Join only these preparations so discard/cleanup never races worktree creation.
  const preparingRuns = new Map()
  const cancellingTodos = new Set()
  function assertNotCancelling(todoId) {
    if (cancellingTodos.has(todoId)) throw Object.assign(new Error('任务正在取消，请稍候'), { status: 409 })
  }

  function beginPreparation(todoId, kind, dispatchId = nextDispatchId()) {
    const pending = preparingRuns.get(todoId) || new Set()
    const { promise, resolve } = Promise.withResolvers()
    const entry = {
      cancelled: false,
      kind, dispatchId,
      done: promise,
      finish() {
        pending.delete(entry)
        if (!pending.size) preparingRuns.delete(todoId)
        resolve()
      },
    }
    pending.add(entry)
    preparingRuns.set(todoId, pending)
    return entry
  }
  // Sessions stopped by watchdog/cancel that have not yet reported runtime.isRunning(sid) === false (Orca unsettled-sessions).
  const unsettledSessions = new Set()
  // The watchdog and explicit cancel own their stop settlement, including synchronous chat.run.stopped events.
  const watchdogStoppingRuns = new Map() // sessionId -> { kind: 'topic'|'build'|'review', entityId, dispatchId }
  function markWatchdogStopping(sessionId, kind, entityId, dispatchId) {
    if (!sessionId || !dispatchId) return
    watchdogStoppingRuns.set(String(sessionId), { kind, entityId: String(entityId || ''), dispatchId: String(dispatchId) })
  }
  function clearWatchdogStopping(sessionId, dispatchId) {
    const key = String(sessionId || '')
    if (!key) return
    const cur = watchdogStoppingRuns.get(key)
    if (cur && (!dispatchId || cur.dispatchId === String(dispatchId))) watchdogStoppingRuns.delete(key)
  }
  const topicStallWatch = new Map() // topicId -> { sessionId, lastActivityAt, suspicious, warnedAt }
  const lastCompletedTopicRunId = new Map() // topicId -> runId of the most recently finished Chief turn
  const sessionEventChains = new Map() // sessionId -> Promise chain serializing terminal settlements per session
  const nextDispatchId = () => `dsp_${randomBytes(12).toString('hex')}`
  const settledRuns = new Set() // runId -> true (terminal event settled exactly once)
  const diagnosingTopicRuns = new Map() // topicId -> { runId, dispatchId }
  const outboxConflicts = new Map() // runId -> { runId, sessionId, reason, candidateTopicIds, candidateTodoIds, stage, detectedAt }
  const outboxHeldByStop = new Set() // runId -> deferred pending #130 confirmation listener already attached
  let outboxRetryTimer = null
  let outboxFlushInFlight = false
  let todoOutboxFlushInFlight = false
  const todoOutboxInFlight = new Set() // todoId currently consuming a task-card outbox entry
  const pendingBuildGateCache = new Map() // runId -> { todoId, kind, headSha, commitInfo, snap, gate, postGateDrift }
  const pendingReviewNudges = new Map() // originalRunId -> { todoId, sessionId, nudgeRunId, createdAt }
  const stallWatch = new Map() // todoId -> { sessionId, phase, startedAt, lastActivityAt, openTools, suspicious, warnedAt, unknownSince, stopFailNoted }
  const sessionActivity = new Map() // todoId -> { sessionId, stage, startedAt, updatedAt, toolCalls, activeTool, currentCommand, thinking, lastEmittedAt }
  const repoMergeQueues = new Map() // repoKey -> Promise chain serializing autoMergeAfterReview per repo
  let watchdogTickInFlight = false
  let watchdogTickAgain = false
  let quotaTickInFlight = false
  let quotaTickAgain = false
  let tidyMemoriesInFlight = false
  const TIDY_PLAN_TTL_MS = 15 * 60_000
  const pendingTidyPlans = new Map() // planId -> { projectId, accepted, maxDelete, candidates, skipped, expiresAt }

  function isSessionUnsettled(sessionId) {
    const sid = String(sessionId || '').trim()
    if (sid && runtime?.pendingCancellation?.(sid)) return true
    if (!sid || !unsettledSessions.has(sid)) return false
    if (!runtime?.isRunning?.(sid)) {
      unsettledSessions.delete(sid)
      return false
    }
    return true
  }

  // #130: every engine session a topic speaks through (its chief session, each executor session, the turn in
  // charge). While any of them has an unconfirmed stop the topic holds: messages queue, nothing drains or fails over,
  // and no fresh session is opened around the old turn, until the stop is confirmed (confirmTopicStopped).
  function topicSessionIds(topic) {
    if (!topic) return []
    return [...new Set([topic.sessionId, activeTopicRuns.get(topic.id)?.sessionId, ...Object.values(topic.executorSessions || {})]
      .filter(Boolean))]
  }

  function topicStopPending(topic) {
    return topicSessionIds(topic).some(sid => runtime?.pendingCancellation?.(sid))
  }

  function assertTopicStopConfirmed(topic, message = '话题的上一回合尚未确认停止') {
    if (topicStopPending(topic)) {
      throw Object.assign(new Error(`${message}，请先在话题中「确认已停止」`), { status: 409 })
    }
  }

  // Why a topic's engine sessions cannot be removed yet: an unconfirmed stop, or a manual compaction (a Hermes turn on
  // record as in flight until its reply). Checked before any row goes, so a refused runtime.remove() is never swallowed
  // after the topic and its way back are gone.
  function topicOwnsSession(topic, sessionId) {
    const sid = String(sessionId || '').trim()
    if (!topic || !sid) return false
    if (topic.sessionId === sid) return true
    const execSessions = topic.executorSessions && typeof topic.executorSessions === 'object' ? topic.executorSessions : {}
    return Object.values(execSessions).includes(sid)
  }

  function isSqliteLockError(err) {
    const msg = String(err?.message || err || '')
    return /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg)
  }

  function topicRemovalBlock(topic) {
    if (topicStopPending(topic)) return '的上一回合尚未确认停止，请先在话题中「确认已停止」'
    if (topicSessionIds(topic).some(sid => compactingSessions.has(sid))) return '正在压缩上下文，请等压缩结束'
    if (hasPendingTopicOutbox(topic.id)) return '仍有待同步的回合结算，请稍后再试'
    return ''
  }

  function occupiedBuildSlots() {
    const ids = new Set(activeBuilds.keys())
    for (const id of reservingBuilds) ids.add(id)
    for (const id of activeGates.keys()) ids.add(id)
    for (const id of heldStopBuilds()) ids.add(id)
    return ids.size
  }

  // #130: a card whose build session still has an unconfirmed stop keeps its build slot even when no in-memory owner
  // is left (a released owner, a question, a path this file forgot): its original turn may still be running against
  // the worktree. Released by the same confirmation that releases the stop. Normally empty, so this costs nothing.
  function heldStopBuilds() {
    const ids = []
    for (const sid of runtime?.pendingStopSessions?.() || []) {
      const todo = db.getTodoBySessionId(sid)
      if (todo?.sessionId === sid) ids.push(todo.id)
    }
    return ids
  }

  function isTrackedBuild(todoId) {
    return cancellingTodos.has(todoId) || activeBuilds.has(todoId) || reservingBuilds.has(todoId) || settlingRuns.has(todoId) || activeGates.has(todoId)
  }

  function enqueueRepoAutoMerge(repoKey, fn) {
    const k = String(repoKey || '__default__')
    const prev = repoMergeQueues.get(k) || Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    const tracked = next.then(() => {}, () => {}).finally(() => {
      if (repoMergeQueues.get(k) === tracked) repoMergeQueues.delete(k)
    })
    repoMergeQueues.set(k, tracked)
    return next
  }

  function extractToolCommand(data) {
    if (!data || typeof data !== 'object') return ''
    const input = data.input && typeof data.input === 'object' ? data.input : (data.args && typeof data.args === 'object' ? data.args : null)
    const raw = data.command
      || input?.command
      || input?.cmd
      || input?.path
      || input?.file_path
      || input?.filePath
      || input?.query
      || input?.pattern
      || data.title
      || ''
    return clampText(String(raw || '').replace(/\s+/g, ' ').trim(), 120)
  }

  function initLiveActivity(todoId, sessionId, stage) {
    if (!todoId || !sessionId) return
    const now = clock()
    const key = String(todoId)
    const prev = sessionActivity.get(key)
    const sameSession = prev && prev.sessionId === String(sessionId) && prev.stage === String(stage || 'building')
    sessionActivity.set(key, {
      sessionId: String(sessionId),
      stage: String(stage || 'building'),
      startedAt: sameSession ? prev.startedAt : now,
      updatedAt: now,
      toolCalls: sameSession ? prev.toolCalls : 0,
      activeTool: '',
      lastTool: sameSession ? (prev.lastTool || '') : '',
      currentCommand: '',
      thinking: false,
      lastEmittedAt: 0,
    })
  }

  function clearLiveActivity(todoId) {
    const key = String(todoId || '')
    if (!key) return
    if (sessionActivity.delete(key)) {
      emit('core.todo.activity', { todoId: key, liveActivity: null })
    }
  }

  function liveActivityView(todoId) {
    const a = sessionActivity.get(String(todoId || ''))
    if (!a) return null
    return {
      stage: a.stage,
      startedAt: a.startedAt,
      updatedAt: a.updatedAt,
      toolCalls: a.toolCalls,
      activeTool: a.activeTool,
      lastTool: a.lastTool || '',
      currentCommand: a.currentCommand,
      thinking: Boolean(a.thinking),
    }
  }

  function emitLiveActivityThrottled(todoId, { force = false } = {}) {
    const key = String(todoId || '')
    const a = sessionActivity.get(key)
    if (!a) return
    const now = clock()
    if (!force && a.lastEmittedAt > 0 && (now - a.lastEmittedAt) < 450) return
    a.lastEmittedAt = now
    emit('core.todo.activity', { todoId: key, liveActivity: liveActivityView(key) })
  }

  // #133 Quota and credential reads use the Hermes profile the model catalog reads: same resolver, same inputs.
  function quotaProbeOptions() {
    return {
      ...(discoveryEnv ? { env: discoveryEnv } : {}),
      ...(discoveryHome ? { home: discoveryHome } : {}),
      hermesProfile: discovery.hermesProfile(),
    }
  }

  function readRecentHermesErrorHint(now = clock(), harness = '') {
    if (!String(harness || '').toLowerCase().includes('hermes')) return ''
    // #133 Hermes writes errors.log under the selected profile (hermes_logging: <HERMES_HOME>/logs). An unknown
    // selection gives no hint rather than another profile's log.
    const profileHome = hermesErrorLogPath ? '' : discovery.hermesProfile()?.home
    const logPath = hermesErrorLogPath || (profileHome ? join(profileHome, 'logs', 'errors.log') : '')
    if (!logPath) return ''
    try {
      if (!existsSync(logPath)) return ''
      const st = statSync(logPath)
      if (!st.isFile() || st.size <= 0) return ''
      if (now - st.mtimeMs > 5 * 60 * 1000) return ''
      const maxBytes = 8192
      const start = Math.max(0, st.size - maxBytes)
      const len = Math.min(maxBytes, st.size)
      const buf = Buffer.alloc(len)
      const fd = openSync(logPath, 'r')
      try {
        readSync(fd, buf, 0, len, start)
      } finally {
        closeSync(fd)
      }
      const tail = buf.toString('utf8')
      const excerpt = extractProviderErrorExcerpt(tail)
      if (excerpt) return excerpt
      const lines = tail.split('\n').map(l => l.trim()).filter(Boolean)
      const matched = lines.reverse().find(l => /(?:429|404|401|403|quota|rate.?limit|knows no model|restricted|timeout|backoff|retry|error)/i.test(l))
      return matched ? clampText(matched, 240) : ''
    } catch {
      return ''
    }
  }

  function resolveTestGateTimeoutMs(project = null) {
    const projSec = Number(project?.testTimeoutSec || 0)
    if (Number.isFinite(projSec) && projSec > 0) {
      return clampTestGateTimeoutSec(projSec) * 1000
    }
    if (testGateTimeoutMs !== undefined && testGateTimeoutMs !== null && Number.isFinite(Number(testGateTimeoutMs)) && Number(testGateTimeoutMs) > 0) {
      return Math.max(100, Math.floor(Number(testGateTimeoutMs)))
    }
    const globalSec = clampTestGateTimeoutSec(db.getSettings().testGateTimeoutSec, DEFAULT_TEST_GATE_TIMEOUT_SEC)
    return globalSec * 1000
  }

  async function runTrackedTestGate({ todoId, todoNumber = null, command, cwd, project = null, sessionId = '', runId = '', bindGitHead = false, baseDrift = null }) {
    const timeoutMs = resolveTestGateTimeoutMs(project)
    const ac = new AbortController()
    const onGlobalAbort = () => ac.abort()
    if (abortController.signal.aborted) ac.abort()
    else abortController.signal.addEventListener('abort', onGlobalAbort, { once: true })
    activeGates.set(todoId, { ac, startedAt: clock(), timeoutMs, sessionId, runId })
    const gateAct = sessionActivity.get(String(todoId))
    if (gateAct) {
      gateAct.stage = 'gate'
      gateAct.activeTool = 'test_gate'
      gateAct.currentCommand = clampText(String(command || '').trim(), 120)
      gateAct.thinking = false
      gateAct.updatedAt = clock()
      emitLiveActivityThrottled(todoId, { force: true })
    } else if (command && String(command).trim()) {
      sessionActivity.set(String(todoId), {
        sessionId: String(sessionId || ''),
        stage: 'gate',
        startedAt: clock(),
        updatedAt: clock(),
        toolCalls: 0,
        activeTool: 'test_gate',
        lastTool: 'test_gate',
        currentCommand: clampText(String(command || '').trim(), 120),
        thinking: false,
        lastEmittedAt: 0,
      })
      emitLiveActivityThrottled(todoId, { force: true })
    }
    try {
      const cmdText = String(command || '').trim()
      let gateDrift = baseDrift?.available ? baseDrift : null
      if (bindGitHead && cmdText && !gateDrift) {
        const curTodo = db.getTodo(todoId)
        gateDrift = await readTodoBaseDrift(curTodo ? { ...curTodo, worktreePath: cwd || curTodo.worktreePath } : { worktreePath: cwd }, project)
      }
      if (ac.signal.aborted) return { cancelled: true }
      const compactDrift = compactBaseBranchDrift(gateDrift)
      if (cmdText) {
        const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000))
        const driftSuffix = gateDrift?.notice ? ` | ${gateDrift.notice}` : ''
        db.appendTodoTimeline(todoId, `开始运行测试门禁（上限 ${timeoutSec}s）：${clampText(cmdText, 160)}${driftSuffix}`)
        emit('core.todo.gate.started', {
          todoId,
          command: cmdText,
          timeoutMs,
          ...(compactDrift ? { baseDrift: compactDrift } : {}),
        })
      }
      let headSha = ''
      if (bindGitHead && cmdText) {
        const before = await readReviewBinding(cwd, { repoPath: project.repoPath })
        if (!before.headSha || !before.clean) throw new Error('测试门禁无法绑定工作树 HEAD，请检查工作树及未提交改动')
        headSha = before.headSha
      }
      if (ac.signal.aborted) return { cancelled: true }
      const gate = await runDeterministicTestGate({
        command, cwd, timeoutMs,
        signal: ac.signal,
        todoId,
        todoNumber: todoNumber ?? db.getTodo(todoId)?.number ?? null,
      })
      if (headSha && gate.exitCode === 0 && !ac.signal.aborted) {
        const after = await readReviewBinding(cwd, { repoPath: project.repoPath })
        if (!after.clean || after.headSha !== headSha) {
          throw new Error('测试门禁期间工作树 HEAD 或文件发生变化，结果失效，请重新测试')
        }
      }
      if (headSha) gate.headSha = headSha
      if (compactDrift) gate.baseDrift = compactDrift
      return { gate, cancelled: ac.signal.aborted, baseDrift: gateDrift }
    } finally {
      if (activeGates.get(todoId)?.ac === ac) activeGates.delete(todoId)
      abortController.signal.removeEventListener('abort', onGlobalAbort)
    }
  }

  function serializeSessionEvent(key, fn) {
    const k = String(key || '__global__')
    const prev = sessionEventChains.get(k) || Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    const tracked = next.then(() => {}, () => {}).finally(() => {
      if (sessionEventChains.get(k) === tracked) sessionEventChains.delete(k)
    })
    sessionEventChains.set(k, tracked)
    return next
  }

  function recordTodoJournal(todo, { eventKind = 'terminal', finalStatus = '', summary = '', actor = 'system', idempotencyKey = '' } = {}) {
    if (!todo?.id) return null
    try {
      const status = finalStatus || todo.phase || 'done'
      const idem = idempotencyKey || `${todo.id}:${eventKind}:${status}:${todo.mergeCommitSha || todo.updatedAt || ''}`
      return db.appendWorkJournal({
        idempotencyKey: idem,
        projectId: todo.projectId || '',
        todoId: todo.id,
        topicId: todo.topicId || '',
        todoNumber: Number(todo.number || 0),
        eventKind,
        finalStatus: status,
        title: todo.title || '',
        summary,
        actor,
      })
    } catch (err) {
      log?.warn?.('[core] appendWorkJournal failed', { todoId: todo.id, error: String(err?.message || err) })
      return null
    }
  }

  function syncWorkJournal(todoId = '', retry = true) {
    let pending = 0
    for (const entry of db.listPendingWorkJournal(todoId)) {
      try {
        // The original key survives a crash between the insert and acknowledgement.
        if (!db.appendWorkJournal(entry)) throw new Error('未找到写入的完工流水')
        db.acknowledgeWorkJournal(entry.idempotencyKey)
      } catch (err) {
        pending++
        log?.warn?.('[core] work_journal pending', { todoId: entry.todoId, error: String(err?.message || err) })
        continue
      }
      if (retry && entry.todoId) db.appendTodoTimeline(entry.todoId, '完工流水已补写')
    }
    return pending
  }

  function finishTodo(id, patch, journal) {
    const finished = db.finishTodoWithPendingJournal(id, patch, journal)
    if (!syncWorkJournal(id, false)) return finished
    return { ...db.appendTodoTimeline(id, '完工流水待同步，可使用 retry_merge 补写'), journalPending: true }
  }

  function unlockDependentTodos(completedTodo, eventsToEmit = null) {
    if (!completedTodo?.id || completedTodo.phase !== 'done') return []
    const unlocked = []
    for (const dep of db.listDependentTodos(completedTodo.id)) {
      if (isTerminalPhase(dep.phase)) continue
      const remaining = db.getUnmetDependencies(dep)
      if (remaining.length > 0) continue
      const updated = db.appendTodoTimeline(dep.id, `前置任务 #${completedTodo.number} 已完成，全部依赖已解锁`)
      const evPayload = { todo: updated || dep, unlockedBy: completedTodo.id }
      if (eventsToEmit) eventsToEmit.push({ type: 'core.todo.unblocked', payload: evPayload })
      else emit('core.todo.unblocked', evPayload)
      unlocked.push(updated || dep)
    }
    return unlocked
  }

  function assertCanCloseTodo(todo, { force = false, ownsFinalization = false } = {}) {
    if (force || !todo) return
    const liveGate = activeGates.has(todo.id)
    const liveBuild = activeBuilds.has(todo.id) || reservingBuilds.has(todo.id) || liveGate
    const liveReview = activeReviews.has(todo.id) || (reservingReviews.get(todo.id) || 0) > 0
    const liveMerge = todo.phase === 'merging' || (!ownsFinalization && inFlightMerges.has(todo.id))
    const unsettled = isSessionUnsettled(todo.sessionId) || isSessionUnsettled(todo.reviewSessionId)
      || Boolean(todo.sessionId && runtime?.isRunning?.(todo.sessionId))
      || Boolean(todo.reviewSessionId && runtime?.isRunning?.(todo.reviewSessionId))
    if (liveBuild || liveReview || liveMerge || unsettled) {
      const why = liveMerge ? '正在合入主分支' : (liveReview ? '独立审查仍在运行' : (liveGate ? '测试门禁仍在运行' : (liveBuild ? '构建会话仍在运行' : '关联会话尚未确认退出')))
      throw Object.assign(
        new Error(`#${todo.number} ${why}，拒绝直接关闭（请先 cancel_build 并等待会话退出）。`),
        { code: 'ITEM_HAS_OPEN_WORK', status: 409 },
      )
    }
  }

  function queuePositionMap() {
    const map = new Map()
    const rows = db.listTodoQueue()
    for (let i = 0; i < rows.length; i += 1) {
      map.set(rows[i].todoId, i + 1)
    }
    return map
  }

  function annotateTodosForListing(todos = []) {
    const qMap = queuePositionMap()
    const maxReworks = db.getSettings().maxAutoReworks ?? REWORK_STREAK_THRESHOLD
    const now = clock()
    return (Array.isArray(todos) ? todos : []).map(t => {
      const st = stallWatch.get(t.id)
      const stallSeconds = st ? Math.max(0, Math.floor((now - st.lastActivityAt) / 1000)) : 0
      const blockedBy = db.getUnmetDependencies(t)
      return {
        ...t,
        queuePosition: qMap.get(t.id) || 0,
        stallSeconds,
        blockedBy,
        reworkLimit: maxReworks,
      }
    })
  }

  function buildTopicActiveWork(todos, projectId, agents, projects) {
    try {
      const qMap = queuePositionMap()
      const unmetDepsById = new Map()
      const stalledIds = new Set()
      for (const t of todos) {
        const unmet = db.getUnmetDependencies(t)
        if (unmet.length) unmetDepsById.set(t.id, unmet)
        if (stallWatch.get(t.id)?.suspicious) stalledIds.add(t.id)
      }
      const agentNamesById = new Map(agents.map(a => [a.id, a.name || a.id]))
      const projectNamesById = projectId
        ? null
        : new Map(projects.map(p => [p.id, p.displayName || p.name || p.id]))
      return formatActiveWorkSnapshot({
        todos,
        queuePositions: qMap,
        unmetDepsById,
        stalledIds,
        agentNamesById,
        projectNamesById,
        concurrency: { active: occupiedBuildSlots(), max: maxConcurrentBuilds() },
      })
    } catch {
      return null
    }
  }

  function resolveEffectiveModelFailure(errText, failure) {
    const code = String(failure?.code || '')
    if (code === 'provider_quota_exceeded') return { switchable: true, category: QUOTA_COOLDOWN_CATEGORY, label: '额度耗尽' }
    if (code === 'provider_rate_limited' || code === 'rate_limit' || code === 'rate_limited') return { switchable: true, category: 'rate_limited', label: '触发限流' }
    if (code === 'provider_overloaded') return { switchable: true, category: 'rate_limited', label: '模型过载拥堵' }
    if (code === 'model_not_found' || code === 'model_unavailable') return { switchable: true, category: 'model_unavailable', label: '模型不可用' }
    if (code === 'provider_auth_invalid' || code === 'provider_account_refused' || code === 'auth_failed' || code === 'unauthorized') return { switchable: true, category: 'auth_error', label: code === 'provider_account_refused' ? '模型访问受限' : '鉴权失败' }
    if (code === 'provider_upstream_error') return { switchable: true, category: 'upstream_fault', label: '上游服务端异常' }
    if (code === 'model_timeout') return { switchable: true, category: 'timeout', label: '请求超时未响应' }
    if (code === 'provider_unreachable' || code === 'provider_stream_dropped') return { switchable: true, category: 'network', label: '网络连接中断' }
    const textCls = classifyModelFailure(errText)
    if (textCls.switchable) return textCls
    if (code === ERROR_CODES.INTERNAL_ERROR) return { switchable: true, category: 'upstream_fault', label: '上游服务端异常' }
    return textCls
  }

  function isUserAbortedFailure(data, errText) {
    const code = String(data?.error_code || data?.errorCode || data?.reason || '').toLowerCase()
    if (code === 'stopped' || code === 'abandoned' || code === 'user_stopped' || code === 'cancelled') return true
    return /^\s*(?:aborted by user|cancelled by user|runtime restarted)\b/i.test(String(errText || ''))
  }
  // #52: cards that legitimately sit in a running phase with no entry in the maps above, so the watchdog's DB
  // orphan scan must leave them alone.
  //   settlingRuns — terminal event received, active entry already dropped, the handler is still settling the card
  //                  (auto-commit, snapshot, test gate up to testGateTimeoutMs, handing over to review). Added before
  //                  the active-map delete, removed in the handler's finally (also when it throws).
  //   parkedRuns   — non-code card whose deliverable was rejected: deliberately kept in `building` waiting for
  //                  message_todo. Cleared as soon as any new run for the card is dispatched.
  const settlingRuns = new Set()
  const settlingBuildMeta = new Map() // todoId -> { runId, dispatchId, sessionId } while settleBuildRun commits/runs gate
  const parkedRuns = new Set()
  const inFlightCardTransitions = new Set() // cardIds currently running a card state transition (#248)
  const isCardBusy = id => isTrackedBuild(id) || activeReviews.has(id) || reservingReviews.has(id) || inFlightMerges.has(id) || todoOutboxInFlight.has(id) || hasPendingTodoOutbox(id)
  const isBuildOrMergeBusy = id => (
    activeBuilds.has(id)
    || reservingBuilds.has(id)
    || activeGates.has(id)
    || settlingBuildMeta.has(id)
    || inFlightMerges.has(id)
  )
  const lastQuotaProbeAt = new Map() // agentId -> ms of the last automatic quota probe (#75)
  let lastAutoHealAt = 0
  let autoHealInFlight = false
  let scheduleTimer = null
  let watchdogTimer = null
  let shuttingDown = false
  let disposed = false
  const rpcView = new AsyncLocalStorage() // #59: per-RPC client view for getStateSnapshot (see dispatchRpc)

  function gateOwnerFor(todo, project = null) {
    if (!todo) return 'chief'
    const proj = project || db.getProject(todo.projectId)
    if (isDeployKind(todo.kind) && proj?.requireHumanForDeploy !== false) return 'human'
    return 'chief'
  }

  function assertDeployRedline(todo, project = null, { caller = 'user', humanApproved = false } = {}) {
    if (!todo || !isDeployKind(todo.kind)) {
      return { approvedAt: Number(todo?.deployApprovedAt || 0), newlyApproved: false }
    }
    const proj = project || db.getProject(todo.projectId)
    if (proj?.requireHumanForDeploy === false) {
      return { approvedAt: Number(todo.deployApprovedAt || 0), newlyApproved: false }
    }
    const existing = Number(todo.deployApprovedAt || 0)
    if (existing > 0) {
      return { approvedAt: existing, newlyApproved: false }
    }
    if (caller === 'user' && humanApproved) {
      return { approvedAt: clock(), newlyApproved: true }
    }
    emit('core.todo.deploy.pending', { todo })
    throw new Error('部署类任务必须由用户放行（部署红线）：请先在看板人工放行后再执行，或在项目设置中关闭 require_human_for_deploy')
  }

  function resolveTodoBuildConfig(todo, project = null) {
    if (!todo) return { config: null, agent: null }
    const proj = project || db.getProject(todo.projectId)
    if (proj?.systemKey === 'adhoc') validateChiefAgentDispatch({ project: proj, requestedAgentId: todo.agentId })
    const builder = builderAgentForTodo(todo, '', proj)
    if (!builder) return { config: null, agent: null }
    const configs = Array.isArray(builder.modelConfigs) ? builder.modelConfigs : []
    if (todo.activeConfigId) {
      const exact = configs.find(c => c && c.id === todo.activeConfigId)
      if (exact) return { config: exact, agent: builder }
    }
    try {
      const pick = pickStartConfig({
        agent: builder,
        preferredConfigId: todo.activeConfigId || '',
        cooldowns: db.listCooldownsForAgent(builder.id),
        quotaSnapshots: db.listQuotaProviders(),
        nowMs: clock(),
      })
      return { config: pick?.config || null, agent: builder }
    } catch {
      return { config: configs[0] || null, agent: builder }
    }
  }

  function resolveTodoBuildModelInfo(todo, project = null) {
    if (!todo) return null
    const proj = project || db.getProject(todo.projectId)
    const builder = todo.agentId ? db.getAgent(todo.agentId) : builderAgentForTodo(todo, '', proj)
    const configs = builder ? normalizeModelConfigs(builder.modelConfigs, builder) : []
    const ms = todo.modelState && typeof todo.modelState === 'object' ? todo.modelState : null
    const activeCfg = (todo.activeConfigId && configs.find(c => c.id === todo.activeConfigId))
      || (ms?.configId && configs.find(c => c.id === ms.configId))
      || (todo.sessionId ? configs[0] : null)
    const model = String(ms?.actualModelId || ms?.requestedModel || activeCfg?.model || '').trim()
    const provider = String(ms?.provider || activeCfg?.provider || '').trim()
    const harness = String(ms?.harness || activeCfg?.harness || '').trim()
    if (!model && !provider && !harness) return null
    const family = detectModelFamily({ model, provider, harness })
    return { family, model, provider, harness, configId: activeCfg?.id || ms?.configId || '' }
  }

  function extractPriorReviewContext(todo) {
    const prev = todo?.review && typeof todo.review === 'object' ? todo.review : null
    if (!prev) return null
    const prevVerdict = String(prev.verdict || '').trim()
    const prevIsChangesRequested = prevVerdict === 'CHANGES_REQUESTED' && !prev.stale
    const prevIsApproved = prevVerdict === 'APPROVED' && !prev.stale
    const rawHeadSha = String(prev.headSha || '').trim()
    // When the immediately prior round was INCONCLUSIVE or stale, preserve the last meaningful
    // CHANGES_REQUESTED baseline & summary so the retry round still gets the real rework delta.
    const carryFromCr = !prevIsChangesRequested && !prevIsApproved
    const previousHeadSha = prevIsChangesRequested || prevIsApproved
      ? rawHeadSha
      : String(prev.previousChangesRequestedHeadSha || rawHeadSha || prev.previousHeadSha || '').trim()
    const previousChangesRequestedSummary = prevIsChangesRequested
      ? String(prev.summary || '').trim()
      : (carryFromCr ? String(prev.previousChangesRequestedSummary || '').trim() : '')
    const previousChangesRequestedHeadSha = prevIsChangesRequested
      ? rawHeadSha
      : (carryFromCr ? String(prev.previousChangesRequestedHeadSha || '').trim() : '')
    const previousChangesRequestedAt = prevIsChangesRequested
      ? Number(prev.reviewedAt || 0)
      : (carryFromCr ? Number(prev.previousChangesRequestedAt || 0) : 0)
    const previousSummaryFullChars = prevIsChangesRequested
      ? Number(prev.summaryFullChars || 0)
      : (carryFromCr ? Number(prev.previousSummaryFullChars || 0) : 0)
    const previousSummaryTruncated = prevIsChangesRequested
      ? Boolean(prev.summaryTruncated)
      : (carryFromCr ? Boolean(prev.previousSummaryTruncated) : false)
    if (!previousHeadSha && !previousChangesRequestedSummary && !prevVerdict) return null
    return {
      previousHeadSha,
      previousVerdict: prevIsChangesRequested
        ? 'CHANGES_REQUESTED'
        : (carryFromCr && previousChangesRequestedSummary ? 'CHANGES_REQUESTED' : prevVerdict),
      previousChangesRequestedSummary,
      previousChangesRequestedHeadSha,
      previousChangesRequestedAt,
      previousSummaryFullChars,
      previousSummaryTruncated,
    }
  }

  function summarizeStartPick(pick, note = '') {
    if (!pick) return null
    return {
      reason: pick.reason || '',
      note: String(note || ''),
      configId: pick.config?.id || '',
      preferredConfigId: pick.preferred?.id || '',
      ...(pick.quota ? {
        quota: {
          state: pick.quota.state,
          providerId: pick.quota.providerId || '',
          providerName: pick.quota.providerName || '',
          label: pick.quota.label || '',
          resetAt: Number(pick.quota.resetAt || 0),
          checkedAt: Number(pick.quota.checkedAt || 0),
        },
      } : {}),
      ...(pick.crossFamily ? { crossFamily: { ...pick.crossFamily } } : {}),
    }
  }

  function collectKnownModelWindows() {
    const merged = { ...db.getModelWindows() }
    const adapterList = adapters instanceof Map
      ? [...adapters.values()]
      : (adapters && typeof adapters === 'object' ? Object.values(adapters) : [])
    for (const a of adapterList) {
      if (!Array.isArray(a?.models)) continue
      const fromAdapter = collectModelWindowsMap(a.models)
      for (const [id, win] of Object.entries(fromAdapter)) {
        merged[id] = win
      }
    }
    return merged
  }

  function enrichModelStateWithContext(modelState, { warnPercent, modelWindows, fallbackModelId = '' } = {}) {
    if (!modelState || typeof modelState !== 'object') return null
    const candidateModelId = modelState.actualModelId || modelState.requestedModel || fallbackModelId || ''
    const contextWindow = parseContextWindow(modelState.contextWindow)
      ?? (candidateModelId && !modelState.unsupported ? resolveModelContextWindow(modelWindows, candidateModelId) : undefined)
      ?? null
    const contextUsed = parseContextUsed(modelState.contextUsed)
    const contextAlert = evaluateContextThreshold({ contextUsed, contextWindow, warnPercent })
    const { contextUsed: _prevUsed, ...rest } = modelState
    return {
      ...rest,
      contextWindow,
      ...(contextUsed !== null ? { contextUsed } : {}),
      contextAlert,
    }
  }

  function mergeAppliedModelState(prevModelState, normalizedMs, sessionId = '') {
    const prev = prevModelState && typeof prevModelState === 'object' ? prevModelState : {}
    const prevActual = String(prev.actualModelId || '').trim()
    const nextActual = String(normalizedMs?.actualModelId || '').trim()
    const prevSid = String(prev.sessionId || '').trim()
    const nextSid = String(sessionId || normalizedMs?.sessionId || '').trim()
    const prevCfg = String(prev.configId || '').trim()
    const nextCfg = String(normalizedMs?.configId || '').trim()
    const modelChanged = Boolean(prevActual && nextActual && prevActual !== nextActual)
    const sessionChanged = Boolean(prevSid && nextSid && prevSid !== nextSid)
    const configChanged = Boolean(prevCfg && nextCfg && prevCfg !== nextCfg)
    const base = (modelChanged || sessionChanged || configChanged)
      ? (({ contextUsed: _u, contextUsedSource: _s, contextUpdatedAt: _t, ...rest }) => rest)(prev)
      : prev
    const incoming = (modelChanged || sessionChanged || configChanged)
      ? (({ contextUsed: _u, contextUsedSource: _s, contextUpdatedAt: _t, ...rest }) => rest)(normalizedMs)
      : normalizedMs
    return {
      ...base,
      ...incoming,
      ...(nextSid ? { sessionId: nextSid } : {}),
    }
  }

  function resetModelStateForTurn(todo, config = null) {
    if (config && typeof config === 'object') {
      return initialModelState(config)
    }
    const prev = todo?.modelState && typeof todo.modelState === 'object' ? todo.modelState : null
    if (!prev) return null
    const { contextUsed: _u, contextUsedSource: _s, contextUpdatedAt: _t, ...restPrev } = prev
    return {
      ...restPrev,
      actualModelId: '',
      currentEffort: '',
      contextWindow: null,
      applied: false,
      unsupported: false,
      rejected: false,
      reason: '',
      effortReason: '',
      effortStatus: prev.requestedEffort ? 'pending' : 'skipped',
    }
  }

  function formatModelStateTimeline(ms) {
    if (!ms || typeof ms !== 'object') return ''
    const parts = []
    if (ms.unsupported && ms.requestedModel) {
      parts.push(`模型切换未生效（引擎不支持）：${ms.reason || ms.requestedModel}`)
      if (ms.actualModelId) parts.push(`当前模型：${ms.actualModelId}`)
    } else if (ms.actualModelId) {
      parts.push(`本轮实际模型：${ms.actualModelId}`)
    } else if (ms.requestedModel) {
      parts.push(`配置模型：${ms.requestedModel}`)
    }
    if (ms.effortStatus === 'unsupported' || ms.effortStatus === 'failed') {
      parts.push(effortFailure(ms.requestedEffort, ms.effortReason || (ms.effortStatus === 'unsupported' ? '引擎不支持' : '设置失败')))
    } else if (ms.effortStatus === 'applied' || ms.effortStatus === 'skipped') {
      parts.push(`effort ${formatEffortLabel(ms.requestedEffort && (ms.currentEffort || ms.requestedEffort))}`)
    }
    return parts.join('；')
  }

  function initialModelState(config) {
    if (!config || typeof config !== 'object') return null
    const norm = normalizeModelTarget({ provider: config.provider, model: config.model })
    const knownWindows = collectKnownModelWindows()
    const knownWindow = resolveModelContextWindow(knownWindows, norm.displayId || config.model || '') ?? null
    return {
      configId: String(config.id || ''),
      harness: String(config.harness || ''),
      requestedProvider: norm.provider,
      requestedModel: norm.displayId,
      requestedEffort: String(config.effort || '').trim(),
      actualModelId: '',
      currentEffort: '',
      contextWindow: knownWindow,
      applied: false,
      unsupported: false,
      effortStatus: config.effort ? 'pending' : 'skipped',
      reason: '',
      effortReason: '',
    }
  }

  function watchStall(todoId, sessionId, phase) {
    if (!todoId || !sessionId) return
    const now = clock()
    stallWatch.set(String(todoId), {
      sessionId: String(sessionId),
      phase: String(phase || 'building'),
      startedAt: now,
      lastActivityAt: now,
      openTools: 0,
      activeTools: [],
      suspicious: false,
      warnedAt: 0,
      unknownSince: 0,
      stopFailNoted: false,
    })
    initLiveActivity(todoId, sessionId, phase)
    emitLiveActivityThrottled(todoId, { force: true })
  }

  function forgetStall(todoId) {
    stallWatch.delete(String(todoId))
    clearLiveActivity(todoId)
  }

  function stallView(todoId) {
    const e = stallWatch.get(String(todoId))
    if (!e) return null
    return {
      silentMs: Math.max(0, clock() - e.lastActivityAt),
      suspicious: Boolean(e.suspicious),
      since: e.lastActivityAt,
      openTools: e.openTools,
      activeTools: [...(e.activeTools || [])],
    }
  }

  function readLastTurnToolCalls(sessionId) {
    if (!runtime || !sessionId) return 0
    try {
      const page = runtime.messages(sessionId, { limit: 30, tail: true })
      const msgs = Array.isArray(page?.messages) ? page.messages : []
      let lastUser = -1
      for (let i = 0; i < msgs.length; i += 1) {
        if (msgs[i]?.role === 'user') lastUser = i
      }
      let total = 0
      for (let i = lastUser + 1; i < msgs.length; i += 1) {
        if (Array.isArray(msgs[i]?.tool_calls)) total += msgs[i].tool_calls.length
      }
      return total
    } catch {
      return 0
    }
  }

  function emit(type, payload = {}) {
    if (TOPIC_FAULT_EVENTS.has(type) && payload?.topicId) payload = withTopicLocator(type, payload)
    try {
      notifications.enqueue(type, payload)
    } catch {
      log?.warn?.('[core] notification scheduling failed')
    }
    try {
      emitEvent(type, { ...payload, timestamp: Date.now() })
    } catch (err) {
      log?.warn?.('[core] emitEvent failed', { type, error: String(err?.message || err) })
    }
  }

  function withTopicLocator(type, payload) {
    let out = payload
    try {
      out = { ...payload, ...topicLocatorFields(db.getTopic(payload.topicId)) }
      log?.warn?.(`[core] ${type.slice('core.'.length)}`, {
        topicId: out.topicId, topicNumber: out.topicNumber, topicCode: out.topicCode,
        sessionId: out.sessionId || '', runId: out.runId || '', errorCode: out.errorCode || out.code || out.stopReason || '',
        ...(out.silentMs !== undefined ? { silentMs: out.silentMs } : {}),
      })
    } catch {}
    return out
  }

  // The topic's last unresolved fault (topics.last_error_json); a failed write never breaks the failure path itself.
  function recordTopicFault(topicId, fault) {
    try {
      db.setTopicLastError(topicId, fault)
    } catch (err) {
      log?.warn?.('[core] record topic fault failed', { topicId, error: String(err?.message || err) })
    }
  }

  function resolveRuntimeEngine(harness) {
    const raw = String(harness || db.getSettings().defaultHarness || defaultHarness || 'hermes-acp').trim()
    const manifest = registry?.get?.(raw)
    if (manifest?._meta?.['infinite-code']?.engine) {
      return String(manifest._meta['infinite-code'].engine)
    }
    if (adapters instanceof Map) {
      if (adapters.has(raw)) return raw
      const stripped = stripAcpSuffix(raw)
      if (adapters.has(stripped)) return stripped
    } else if (adapters && typeof adapters === 'object') {
      if (Object.hasOwn(adapters, raw)) return raw
      const stripped = stripAcpSuffix(raw)
      if (Object.hasOwn(adapters, stripped)) return stripped
    }
    return stripAcpSuffix(raw) || 'hermes'
  }

  function adapterForEngine(engine) {
    if (adapters instanceof Map) return adapters.get(engine) || null
    if (adapters && typeof adapters === 'object') return adapters[engine] || null
    return null
  }

  // #141 A Hermes ACP session is bound to one HERMES_HOME/profile at launch; switching an Agent or route to a
  // different profile must open a fresh session rather than reusing the previous profile's process/session.
  function canonicalHermesProfile(cfg) {
    return String(cfg?.profile || '').trim().toLowerCase()
  }

  function sameSessionProfile(rt, sessionId, engine, nextConfig) {
    if (engine !== 'hermes' || typeof rt?.getSessionModelConfig !== 'function') return true
    return canonicalHermesProfile(rt.getSessionModelConfig(sessionId)) === canonicalHermesProfile(nextConfig)
  }

  // #58: one row per registered manifest (engine is a free id, no enum). Capabilities come from the manifest;
  // `status` is measured (src/harness/status.mjs): never "available" until this process opened a real session.
  function listAvailableHarnesses() {
    const items = []
    if (registry?.list) {
      for (const m of registry.list()) {
        const meta = m._meta?.['infinite-code'] || {}
        const engine = meta.engine || stripAcpSuffix(m.id)
        const caps = meta.capabilities || {}
        const matrix = {}
        for (const k of ['interject', 'checkpoint', 'compaction']) matrix[k] = caps[k] === undefined ? null : caps[k]
        items.push({
          id: m.id,
          name: m.name || m.id,
          engine,
          // #65: adapter family; a stream-json row carries interject=false / checkpoint="restart" from its manifest.
          protocol: meta.protocol || 'acp',
          vendor: meta.vendor || '',
          modes: Array.isArray(meta.modes) ? [...meta.modes] : [],
          version: m.version || '',
          description: m.description || '',
          repository: m.repository || '',
          permission: meta.permission || '',
          capabilities: {
            loadSession: caps.loadSession === true,
            resumeSession: caps.resumeSession === true,
            usage: caps.usage === true,
            http_mcp: caps.http_mcp === true,
            ...matrix,
          },
          status: (() => {
            const adp = adapterForEngine(engine)
            const baseStatus = harnessStatus({
              manifest: m,
              adapter: adp,
              noEngine: !adapters,
              env: discoveryEnv || process.env,
              ...(discoveryHome === undefined ? {} : { home: discoveryHome }),
              discovery: discovery.getEntry(m.id),
              probing: discovery.isProbing(m.id),
              adapterCatalogSuperseded: isAdapterCatalogSuperseded(m.id, adp),
            })
            const update = harnessUpdater.statusFor(m, { currentVersion: baseStatus.installedVersion || '', adapter: adp })
            return update ? { ...baseStatus, update } : baseStatus
          })(),
        })
        requestHarnessVersion(m, items[items.length - 1].status)
      }
    }
    if (!items.length && adapters) {
      const keys = adapters instanceof Map ? [...adapters.keys()] : Object.keys(adapters)
      for (const key of keys) {
        items.push({ id: key, name: key, engine: stripAcpSuffix(key), vendor: '', modes: [] })
      }
    }
    return items
  }

  // #158 Installed version of a CLI launched from this host: one background `--version` per binary (cli-version.mjs),
  // gated like the catalog probes (never with --no-engine or in a one-shot --rpc process); the rows are re-sent once
  // an answer changes what they show.
  function requestHarnessVersion(manifest, status) {
    if (!harnessAutoProbe || !adapters || shuttingDown) return
    // #229 Also the CLI an ACP wrapper is told to run (claude-agent-acp → claude, codex-acp → codex).
    for (const target of [cliVersionTarget(manifest, status), cliCompanionVersionTarget(manifest, status)]) {
      const read = target && requestCliVersion(target.id, target.path, { args: target.args, env: discoveryEnv || process.env })
      read?.then(changed => { if (changed && !shuttingDown) emit('core.harnesses.updated', { harnessId: manifest.id, harnesses: listAvailableHarnesses() }) }, () => {})
    }
  }

  function readLastAssistantReply(sessionId) {
    if (!runtime || !sessionId) return ''
    try {
      const page = runtime.messages(sessionId, { limit: 30, tail: true })
      const msgs = Array.isArray(page?.messages) ? page.messages : []
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        // An empty/tool-only turn must never inherit a previous answer or deliverable.
        if (msgs[i]?.role === 'user') break
        if (msgs[i]?.role === 'assistant') return String(msgs[i].content || '').trim()
      }
    } catch {}
    return ''
  }

  function ensureRuntimeAvailable() {
    if (shuttingDown) throw Object.assign(new Error('内核正在关停'), { status: 503 })
    if (!runtime) throw new Error('Session runtime is not attached to core engine')
    return runtime
  }

  function ensureWorktreeDeps(todo, project) {
    if (isCodeKind(todo?.kind) && todo?.worktreePath && project?.repoPath) {
      try {
        bootstrapWorktreeDependencies(project.repoPath, todo.worktreePath)
      } catch (err) {
        log?.warn?.('[core] bootstrapWorktreeDependencies failed', { todoId: todo.id, error: String(err?.message || err) })
      }
    }
  }

  async function readTodoBaseDrift(todo, project, { checkConflict = true } = {}) {
    if (!todo?.worktreePath || !project || isWorkspaceProject(project)) return null
    if (!existsSync(todo.worktreePath)) return null
    try {
      const drift = await inspectBaseBranchDrift({
        repoPath: project.repoPath || '',
        worktreePath: todo.worktreePath,
        baseBranch: todo.baseBranch || project.defaultBranch || 'main',
        baseSha: todo.baseSha || '',
        checkConflict,
      })
      return drift?.available ? drift : null
    } catch {
      return null
    }
  }

  function mergeDiffStatWithDrift(diffStat, drift) {
    const base = diffStat && typeof diffStat === 'object' ? { ...diffStat } : {}
    if (!drift?.available) return base
    return {
      ...base,
      diffBaseSha: drift.diffBaseSha,
      diffBaseSource: drift.diffBaseSource,
      baseTipSha: drift.baseTipSha,
      baseBehind: drift.behind,
      baseAhead: drift.ahead,
      baseAdvanced: drift.baseAdvanced,
      baseRewound: drift.baseRewound,
      baseDriftStatus: drift.status,
    }
  }

  function agentInFlightCount(agentId) {
    let n = 0
    for (const b of activeBuilds.values()) if (b.agentId === agentId) n += 1
    for (const r of activeReviews.values()) if (r.agentId === agentId) n += 1
    return n
  }

  function getAgentLoadStats(agentId) {
    let inFlightBuilds = 0
    let inFlightReviews = 0
    for (const b of activeBuilds.values()) if (b.agentId === agentId) inFlightBuilds += 1
    for (const r of activeReviews.values()) if (r.agentId === agentId) inFlightReviews += 1
    return { inFlightBuilds, inFlightReviews }
  }

  function buildOwnedProjectsByAgent() {
    const map = new Map()
    for (const p of db.listProjects()) {
      if (!p?.ownerAgentId) continue
      const list = map.get(p.ownerAgentId) || []
      list.push(p)
      map.set(p.ownerAgentId, list)
    }
    return map
  }

  // A deleted fixed ID must never resolve to another agent with that display name.
  function requireAdhocAgent(agentId, errorMessage = '临时任务执行者不存在，请新建任务卡指定新执行者') {
    const agent = db.getAgent(agentId)
    if (!agent || agent.id !== agentId) {
      throw Object.assign(new Error(errorMessage), {
        code: 'AGENT_DISPATCH_FORBIDDEN', status: 400,
      })
    }
    return agent
  }

  function validateChiefAgentDispatch({
    project,
    requestedAgentId = '',
    caller = 'user',
    allowAgentOverride = false,
    overrideReason = '',
    enforceOwnership = true,
  } = {}) {
    const rawRef = String(requestedAgentId || '').trim()
    const adhoc = project?.systemKey === 'adhoc'
    if (!rawRef) {
      if (adhoc) {
        const owners = buildOwnedProjectsByAgent()
        const choices = db.listAgents()
          .filter(a => a.role !== 'reviewer' && a.role !== 'chief' && !owners.has(a.id))
          .map(a => `${a.name} (${a.id}) — ${clampText(a.description || a.roleLabel || a.role, 160)}`)
        throw Object.assign(
          new Error(`临时任务必须指定 agent_id。可选 Agent 和能力：${choices.join('；') || '暂无，请先配置通用执行 Agent'}`),
          { code: 'AGENT_DISPATCH_FORBIDDEN', status: 400 },
        )
      }
      return { agentId: '', overridden: false, overrideNote: '' }
    }
    const target = adhoc ? requireAdhocAgent(requestedAgentId) : db.findAgentByRef(rawRef)
    if (!adhoc && caller !== 'chief') {
      return { agentId: target ? target.id : rawRef, overridden: false, overrideNote: '' }
    }
    if (!target) {
      throw Object.assign(
        new Error(`未找到指定的 Agent：${rawRef}（请先调用 list_agents 核对可用 Agent ID；留空将自动使用项目专属主程）`),
        { code: 'AGENT_DISPATCH_FORBIDDEN', status: 400 },
      )
    }
    if (target.role === 'chief') {
      throw Object.assign(
        new Error(`禁止将总管自身「${target.name} (${target.id})」作为任务卡执行者派发；总管仅负责编排调度。`),
        { code: 'AGENT_DISPATCH_FORBIDDEN', status: 400 },
      )
    }
    if (target.role === 'reviewer') {
      throw Object.assign(
        new Error(`「${target.name} (${target.id})」是只读独立审查官，禁止作为任务卡构建主程派发；请通过 reviewer_agent_id 或 run_review 调度审查。`),
        { code: 'AGENT_DISPATCH_FORBIDDEN', status: 400 },
      )
    }
    if (!project) {
      return { agentId: target.id, overridden: false, overrideNote: '' }
    }
    const projName = project.displayName || project.name || project.id
    const ownedMap = buildOwnedProjectsByAgent()
    const foreignProjects = (ownedMap.get(target.id) || []).filter(p => p.id !== project.id)
    const owner = project.ownerAgentId ? db.getAgent(project.ownerAgentId) : null
    if (project.ownerAgentId !== target.id && foreignProjects.length > 0) {
      const foreignNames = foreignProjects.map(p => p.displayName || p.name || p.id).join('、')
      const ownerHint = owner
        ? `本项目专属主程为「${owner.name} (${owner.id})」，且同一专属主程支持多张任务卡同时并发执行，请省略 agent_id 或传 ${owner.id}`
        : adhoc ? '请明确指定未绑定其他项目的执行 Agent' : '请省略 agent_id 使用未绑定其他项目的通用 Agent'
      throw Object.assign(
        new Error(`禁止跨项目派单：「${target.name} (${target.id})」是项目「${foreignNames}」的专属主程，不可派发给项目「${projName}」。${ownerHint}。`),
        { code: 'AGENT_DISPATCH_FORBIDDEN', status: 403 },
      )
    }
    if (enforceOwnership && owner && target.id !== owner.id) {
      const cleanReason = String(overrideReason || '').trim()
      if (!allowAgentOverride || cleanReason.length < 4) {
        const ownerDesc = `「${owner.name} (${owner.id})」`
        throw Object.assign(
          new Error(`项目「${projName}」已绑定专属主程 ${ownerDesc}，默认禁止外派给「${target.name} (${target.id})」。同一专属主程支持多张任务卡同时并发执行（每张卡独立 Git worktree 与会话），无需为并行而换用通用 Agent；请省略 agent_id 或传 ${owner.id}。仅当本项目确需细分专职角色或用户本轮明确要求借调时，才可显式传 allow_agent_override=true 与不少于 4 字的具体 override_reason。`),
          { code: 'AGENT_OWNERSHIP_REQUIRED', status: 403 },
        )
      }
      return {
        agentId: target.id,
        overridden: true,
        overrideNote: `大总管显式偏离项目专属主程（${owner.name} → ${target.name}，原因：${clampText(cleanReason, 160)}）`,
      }
    }
    return { agentId: target.id, overridden: false, overrideNote: '' }
  }

  function validateChiefReviewerDispatch({
    project = null,
    todo = null,
    requestedReviewerId = '',
    builderAgentId = '',
    caller = 'user',
  } = {}) {
    const rawRef = String(requestedReviewerId || '').trim()
    if (!rawRef) return { reviewerAgentId: '' }
    const target = db.findAgentByRef(rawRef)
    if (caller !== 'chief') {
      return { reviewerAgentId: target ? target.id : rawRef }
    }
    if (!target) {
      throw Object.assign(
        new Error(`未找到指定的独立审查官 Agent：${rawRef}（请先调用 list_agents 核对 role=reviewer 的审查官 ID）`),
        { code: 'AGENT_DISPATCH_FORBIDDEN', status: 400 },
      )
    }
    if (target.role !== 'reviewer') {
      throw Object.assign(
        new Error(`「${target.name} (${target.id})」角色为 ${target.role}，不是只读独立审查官（role=reviewer），禁止指定为审查官。`),
        { code: 'AGENT_DISPATCH_FORBIDDEN', status: 403 },
      )
    }
    const effectiveBuilder = String(builderAgentId || todo?.agentId || project?.ownerAgentId || '').trim()
    if (effectiveBuilder && target.id === effectiveBuilder) {
      throw Object.assign(
        new Error(`禁止将本卡执行主程「${target.name} (${target.id})」指定为独立审查官（违反独立审查边界）。`),
        { code: 'AGENT_DISPATCH_FORBIDDEN', status: 403 },
      )
    }
    return { reviewerAgentId: target.id }
  }

  function validateChiefProjectAgents({ project = null, ownerAgentId, reviewerAgentId, caller = 'chief' } = {}) {
    const out = {}
    const projName = project ? (project.displayName || project.name || project.id) : '新建项目'
    if (ownerAgentId !== undefined) {
      const rawOwner = String(ownerAgentId || '').trim()
      const curOwner = project?.ownerAgentId ? db.getAgent(project.ownerAgentId) : null
      if (caller === 'chief' && curOwner) {
        const resolved = rawOwner ? db.findAgentByRef(rawOwner) : null
        if (!rawOwner || !resolved || resolved.id !== curOwner.id) {
          throw Object.assign(
            new Error(`项目「${projName}」已绑定专属主程「${curOwner.name} (${curOwner.id})」，禁止总管通过 configure_project 清空或更换现有专属主程；如需变更请由用户在工作台项目设置中修改。`),
            { code: 'AGENT_OWNERSHIP_REQUIRED', status: 403 },
          )
        }
        out.ownerAgentId = curOwner.id
      } else if (!rawOwner) {
        out.ownerAgentId = ''
      } else {
        const target = db.findAgentByRef(rawOwner)
        if (!target) {
          throw Object.assign(
            new Error(`未找到指定的项目专属主程 Agent：${rawOwner}（请先调用 list_agents 核对可用 Agent ID）`),
            { code: 'AGENT_DISPATCH_FORBIDDEN', status: 400 },
          )
        }
        if (target.role === 'chief' || target.role === 'reviewer') {
          throw Object.assign(
            new Error(`「${target.name} (${target.id})」角色为 ${target.role}，不可设为项目专属主程（owner_agent_id）。`),
            { code: 'AGENT_DISPATCH_FORBIDDEN', status: 400 },
          )
        }
        out.ownerAgentId = target.id
      }
    }
    if (reviewerAgentId !== undefined) {
      const rawRev = String(reviewerAgentId || '').trim()
      if (!rawRev) {
        out.reviewerAgentId = ''
      } else {
        const revCheck = validateChiefReviewerDispatch({ project, requestedReviewerId: rawRev, caller })
        out.reviewerAgentId = revCheck.reviewerAgentId
      }
    }
    return out
  }

  function pickAgentByRole(preferredId, fallbackRole) {
    if (preferredId) {
      const found = db.findAgentByRef(preferredId)
      if (found) {
        const badBuilder = fallbackRole === 'builder' && (found.role === 'chief' || found.role === 'reviewer')
        const badReviewer = fallbackRole === 'reviewer' && found.role === 'chief'
        if (!badBuilder && !badReviewer) return found
      }
    }
    const all = db.listAgents()
    const matches = all.filter(a => a.role === fallbackRole)
    if (!matches.length) return null
    let pool = matches
    if (fallbackRole === 'builder') {
      const dedicatedOwnerIds = new Set(db.listProjects().map(p => p.ownerAgentId).filter(Boolean))
      const generalPool = matches.filter(a => !dedicatedOwnerIds.has(a.id))
      if (!generalPool.length) return null
      pool = generalPool
    }
    if (pool.length === 1) return pool[0]
    // Use the same measured status as the engine settings. A working npx session can
    // legitimately have no native binary and a negative static discovery entry.
    const states = new Map()
    const scored = pool.map((a, idx) => {
      if (!states.has(a.harness)) {
        const manifest = registry?.get?.(a.harness)
        const adapter = adapterForEngine(resolveRuntimeEngine(a.harness))
        const cached = discovery.getEntry(a.harness)
        const status = manifest && adapters
          ? harnessStatus({ manifest, adapter, discovery: cached })
          : adapter?.health?.() || cached
        states.set(a.harness, status?.state || 'unknown')
      }
      const st = states.get(a.harness)
      const unavailable = (st === 'not-installed' || st === 'needs-auth' || st === 'error' || st === 'missing' || st === 'unavailable') ? 1 : 0
      const paused = fallbackRole === 'builder' && db.getActiveQuotaPause(a.id) ? 1 : 0
      return { agent: a, unavailable, paused, load: agentInFlightCount(a.id), unverified: st === 'available' ? 0 : 1, idx }
    })
    scored.sort((a, b) => a.unavailable - b.unavailable || a.paused - b.paused || a.load - b.load || a.unverified - b.unverified || a.idx - b.idx)
    return scored[0].agent
  }

  function collectRelevantMemories({ projectId = '', agentId = '', purpose = '', todoId = '', topicId = '', budget = null } = {}) {
    if (!db.getSettings().memoryEnabled) return ''
    const { text, stats } = db.selectMemoryHome({ projectId, agentId, budget })
    const diag = { purpose, todoId, topicId, ...stats, injectedIds: undefined, omittedIds: undefined }
    log?.info?.(`[core] memory injection 已注入 ${stats.injected} / 总 ${stats.total}`, diag)
    emit('core.memory.injection', diag) // diagnostics: 已注入 N / 总 M
    return text
  }

  function collectRelevantDocuments({ projectId = '', topicId = '', todoId = '', chief = false, executor = false, purpose = '', budget = null } = {}) {
    const { text, stats } = db.selectDocumentIndex({ projectId, topicId, todoId, chief, executor, budget })
    if (stats.total > 0) {
      const diag = { purpose, todoId, topicId, ...stats, injectedIds: undefined, omittedIds: undefined }
      log?.info?.(`[core] document index injection 已注入 ${stats.injected} / 总 ${stats.total}`, diag)
      emit('core.document.injection', diag)
    }
    return text
  }

  async function wakeManagingTopic(todo, trigger, detail = '', { wakeKey = '', originRunId = '', baseDrift = undefined } = {}) {
    if (shuttingDown) return null
    const topicId = db.getTodoWatch(todo.id)?.topicId || todo.topicId
    if (!topicId) return null
    const topic = db.getTopic(topicId)
    if (!topic) return null
    // #59: an archived topic is never woken (no prompt, no notification event); the skip is logged once per wake.
    if (topic.archived) {
      db.appendWakeLog({ topicId, todoId: todo.id, trigger, status: 'skipped_archived', summary: detail || `${todo.title} -> ${todo.phase}` })
      return null
    }
    const project = db.getProject(todo.projectId)
    const agentName = todo.agentId ? (db.getAgent(todo.agentId)?.name || '') : ''
    const drift = (trigger === 'merged' || trigger === 'completed' || isTerminalPhase(todo.phase))
      ? null
      : (baseDrift !== undefined
          ? (baseDrift?.available ? baseDrift : null)
          : await readTodoBaseDrift(todo, project))
    if (shuttingDown) return null
    const prompt = buildAutomatedWakePrompt({ trigger, todo, project, detail, agentName, baseDrift: drift })
    if (topic.autopilot && runtime && wakeLedgerActive(Boolean(wakeKey))) {
      return deliverLedgeredWake({ todo, topic, trigger, detail, prompt, wakeKey, originRunId }) // #64
    }
    db.appendWakeLog({ topicId, todoId: todo.id, trigger, status: 'sent', summary: detail || `${todo.title} -> ${todo.phase}` })
    emit('core.wake', { topicId, todoId: todo.id, trigger, phase: todo.phase })
    if (topic.autopilot && runtime) {
      try {
        await sendTopicMessage({
          topicId,
          content: prompt,
          meta: {
            automatedWake: true,
            trigger,
            todoId: todo.id,
            expectedPhase: todo.phase || '',
            ...(originRunId ? { originRunId } : {}),
          },
        })
      } catch (err) {
        log?.warn?.('[core] autopilot wake failed', { topicId, todoId: todo.id, error: String(err?.message || err) })
      }
    }
    return { topicId, trigger }
  }

  function resolveMessageAttachments(rawList) {
    if (!Array.isArray(rawList) || rawList.length === 0) return []
    const out = []
    const seen = new Set()
    for (const item of rawList) {
      const id = typeof item === 'string' ? item.trim() : String(item?.id || '').trim()
      if (!id || seen.has(id)) continue
      const rec = db.getAttachment(id)
      if (!rec) continue
      const localPath = resolveAttachmentFilePath(dataDir, rec.relPath)
      if (!localPath) continue
      seen.add(id)
      out.push({
        id: rec.id,
        originalName: rec.originalName,
        mime: rec.mime,
        size: rec.size,
        sha256: rec.sha256,
        width: rec.width,
        height: rec.height,
        url: `/api/attachments/${rec.id}`,
        localPath,
      })
      if (out.length >= 20) break
    }
    return out
  }

  function formatAttachmentsForAgent(attachments) {
    if (!Array.isArray(attachments) || attachments.length === 0) return ''
    // #71: documents ride along too; keep the original header when every attachment is an image.
    const allImages = attachments.every(a => String(a?.mime || '').startsWith('image/'))
    const lines = [allImages ? '[附带图片附件]' : '[附带附件（图片 / 文档）]']
    for (const a of attachments) {
      const dims = a.width && a.height ? `, ${a.width}x${a.height}` : ''
      lines.push(`- ${a.originalName || a.id} (${a.id}, ${a.mime}${dims}, ${a.size} bytes)`)
      lines.push(`  本地路径: ${a.localPath}`)
      lines.push(`  访问地址: ${a.url}`)
    }
    return lines.join('\n')
  }

  function resolveTopicDirectConfig(topic) {
    const activeId = String(topic?.activeConfigId || '')
    if (!activeId.startsWith('catalog:')) return null
    const ms = topic?.modelState && typeof topic.modelState === 'object' ? topic.modelState : null
    const candidates = [
      ms?.pendingSelection?.configId === activeId ? ms.pendingSelection.directConfig : null,
      ms?.userSelection?.configId === activeId ? ms.userSelection.directConfig : null,
      ms?.directConfig?.id === activeId ? ms.directConfig : null,
    ]
    const dc = candidates.find(c => c && typeof c === 'object' && c.harness && c.model)
    return dc ? { ...dc } : null
  }

  // The chief is the default orchestration mode of a topic (executorAgentId === ''). Selecting the chief agent itself as an
  // independent executor would open a separate adhoc session for it with a rewritten system prompt, detached from the
  // topic's normal chief context. Reject it: role === 'chief', or the topic's / the global chiefAgentId.
  function assertNonChiefTopicExecutor(agent, topic) {
    if (!agent) return agent
    const chiefIds = [topic?.chiefAgentId, db.getSettings()?.chiefAgentId].filter(Boolean)
    if (agent.role === 'chief' || chiefIds.includes(agent.id)) {
      throw Object.assign(new Error('总管为默认编排模式，不能作为独立执行 Agent；切回总管请留空（选择首项「大总管」）'), {
        code: 'AGENT_DISPATCH_FORBIDDEN', status: 400,
      })
    }
    return agent
  }

  function requireTopicExecutor(id, topic) {
    return assertNonChiefTopicExecutor(requireAdhocAgent(id, '执行 Agent 不存在，请重新选择'), topic)
  }

  function setTopicExecutor(topicId, agentId) {
    const existing = db.getTopic(topicId)
    if (!existing) throw Object.assign(new Error('话题不存在'), { status: 404 })
    if (agentId !== '') {
      requireTopicExecutor(agentId, existing)
      ensureTopicWorkspace(workspaceDir, topicId)
    }
    const topic = db.setTopicExecutor(topicId, agentId)
    emit('core.topic.updated', { topicId })
    return topic
  }

  // The selection is for the next send. An accepted turn keeps its recipient through queueing,
  // failover, reconnect and stop, even when the user changes the selector mid-turn.
  function launchExecutorTurn(topic, text, { meta, overrideConfigId, freshSession, logged, messageId, triedConfigIds = [] }) {
    const rt = ensureRuntimeAvailable()
    // #130: neither a fresh session (fallback, an unsettled one) nor a reused one may start around an unconfirmed stop.
    assertTopicStopConfirmed(topic)
    const agent = requireTopicExecutor(meta.agentId, topic)
    const { config } = pickStartConfig({
      agent, preferredConfigId: overrideConfigId, explicit: Boolean(overrideConfigId),
      cooldowns: db.listCooldownsForAgent(agent.id),
      quotaSnapshots: db.listQuotaProviders(),
      nowMs: clock(),
    })
    const engine = resolveRuntimeEngine(config.harness)
    if (harnessUpdater.isUpdating(engine)) {
      throw Object.assign(new Error(`引擎 ${engine} 正在更新中，请等待更新完成后再试`), { status: 409, code: 'HARNESS_UPDATE_IN_PROGRESS' })
    }
    const cwd = ensureTopicWorkspace(workspaceDir, topic.id)
    const readOnly = isReadOnlyAgent(agent, config, 'executor')
    let sessionId = Object.hasOwn(topic.executorSessions, agent.id) ? topic.executorSessions[agent.id] : ''
    const existing = sessionId && rt.getSession?.(sessionId)
    const context = existing && rt.getSessionContext?.(sessionId)
    const reuse = !freshSession && existing && !isSessionUnsettled(sessionId)
      && existing.agent === engine && existing.cwd === cwd && sessionId !== topic.sessionId
      && sameSessionProfile(rt, sessionId, engine, config)
      && (!context || (context.role === 'executor' && context.agentId === agent.id && !context.projectId))
      && Boolean(context?.readOnly) === readOnly
    if (!reuse) {
      sessionId = rt.createSession({
        title: `Executor: ${agent.name} · ${topic.id}`, agent: engine, cwd, modelConfig: config,
        role: 'executor', agentId: agent.id, projectId: '', ...(readOnly ? { readOnly: true } : {}),
      }).id
    }
    const turnBody = [text, formatAttachmentsForAgent(meta.attachments)].filter(Boolean).join('\n\n')
    let prompt = turnBody
    if (!reuse || !rt.hasLiveSession?.(sessionId)) {
      const history = db.topicHistory(topic.id, agent.id)
      if (logged && history.at(-1)?.role === 'user') history.pop()
      const recent = history.filter(m => m.role !== 'system').map(m => ({
        role: m.role, content: clampText(m.content, 2000),
      }))
      prompt = [
        agent.systemPrompt,
        `你是 ${agent.name}，正在独立会话中直接回复用户。工作目录为 ${cwd}，请将交付文件存放在这里并用相对链接引用。`,
        '当前任务与项目无关，不建卡、不派工、不审查。需要保存知识库成果时用 save_document，只传 title 和 content，自动归入当前话题的产物中心。',
        recent.length ? `本执行会话最近对话（仅供参考）：\n${JSON.stringify(recent)}` : '',
        `用户输入：\n${turnBody}`,
      ].filter(Boolean).join('\n\n')
    }
    const dispatchId = nextDispatchId()
    const executor = { role: 'executor', agentId: agent.id, agentName: meta.agentName, baseDir: cwd }
    const tried = mergeTriedConfigIds(triedConfigIds, config.id)
    const result = rt.run(sessionId, prompt, {
      modelConfig: config,
      settlement: {
        topicId: topic.id,
        todoId: '',
        agentId: agent.id,
        configId: config.id,
        executor,
        dispatchId,
        messageId: messageId || '',
        triedConfigIds: tried,
        wakeIds: [],
      },
    })
    const runId = String(result.run_id || '')
    db.startExecutorTurn(topic.id, agent.id, sessionId)
    activeTopicRuns.set(topic.id, {
      sessionId, runId, messageId, agentId: agent.id, configId: config.id, executor, text: turnBody, dispatchId,
      triedConfigIds: tried,
    })
    topicStallWatch.set(topic.id, { sessionId, startedAt: clock(), lastActivityAt: clock(), suspicious: false, warnedAt: 0 })
    emit('core.topic.run.started', { topicId: topic.id, sessionId, runId, configId: config.id, ...executor })
    return { sessionId, runId, configId: config.id, executor }
  }

  // ---- Topic serial conversation & queue ----
  // Synchronous through rt.run and activeTopicRuns registration. Queue removal follows acceptance.
  // triedConfigIds: configs already tried in the current failover round (see mergeTriedConfigIds).
  function launchTopicTurn(topic, text, { overrideConfigId = '', freshSession = false, meta = {}, logged = true, messageId = '', triedConfigIds = [] } = {}) {
    if (meta.role === 'executor') return launchExecutorTurn(topic, text, { meta, overrideConfigId, freshSession, logged, messageId, triedConfigIds })
    const rt = ensureRuntimeAvailable()
    // #130: neither a fresh session (fallback, an unsettled one) nor a reused one may start around an unconfirmed stop.
    assertTopicStopConfirmed(topic)
    const chief = pickAgentByRole(topic.chiefAgentId || db.getSettings().chiefAgentId, 'chief')
    const cooldowns = chief ? db.listCooldownsForAgent(chief.id) : []
    const directCfg = !overrideConfigId ? resolveTopicDirectConfig(topic) : null
    const pick = directCfg
      ? { config: directCfg, index: -1 }
      : pickStartConfig({
          agent: chief || { harness: defaultHarness, authMode: 'native' },
          preferredConfigId: overrideConfigId || topic.activeConfigId || '',
          explicit: Boolean(overrideConfigId),
          cooldowns,
          quotaSnapshots: db.listQuotaProviders(),
          nowMs: clock(),
        })
    const engine = resolveRuntimeEngine(pick.config.harness)
    if (harnessUpdater.isUpdating(engine)) {
      throw Object.assign(new Error(`引擎 ${engine} 正在更新中，请等待更新完成后再试`), { status: 409, code: 'HARNESS_UPDATE_IN_PROGRESS' })
    }
    const project = topic.projectId ? db.getProject(topic.projectId) : null
    const cwd = project?.repoPath || workspaceDir

    let sessionId = (freshSession || isSessionUnsettled(topic.sessionId)) ? '' : topic.sessionId
    let isNewSession = false
    if (sessionId) {
      const existingSession = rt.getSession?.(sessionId)
      // A live ACP session keeps its original working directory even after a project rebind.
      if (!existingSession || existingSession.agent !== engine || rt.getSessionContext?.(sessionId)?.role === 'executor'
        || !sameSessionProfile(rt, sessionId, engine, pick.config)
        || (existingSession.cwd && cwd && resolve(existingSession.cwd) !== resolve(cwd))) sessionId = ''
    }
    if (!sessionId) {
      const created = rt.createSession({ title: `Topic: ${topic.title}`, agent: engine, cwd, modelConfig: pick.config, role: 'chief' })
      sessionId = created.id
      isNewSession = true
    } else {
      rt.setSessionModelConfig?.(sessionId, pick.config)
    }

    const attachmentBlock = formatAttachmentsForAgent(meta?.attachments)
    const turnBody = [String(text || '').trim(), attachmentBlock].filter(Boolean).join('\n\n')
    const settings = db.getSettings()
    const allProjects = db.listProjects()
    const allAgents = db.listAgents()
    const isColdResume = Boolean(
      !isNewSession
      && sessionId
      && typeof rt.hasLiveSession === 'function'
      && !rt.hasLiveSession(sessionId),
    )
    const memSelection = settings.memoryEnabled
      ? db.selectMemoryHome({ projectId: project?.id, agentId: chief?.id, chief: true, seed: isNewSession || isColdResume })
      : { memories: [], stats: { total: 0, injected: 0, omitted: 0, injectedIds: [], omittedIds: [] } }
    const docSelection = db.selectDocumentIndex({ projectId: project?.id, topicId: topic.id, chief: true })
    const nextInstructionsKey = computeChiefInstructionsKey({ chief, settings, project, projects: allProjects, agents: allAgents, topic })
    const projectTodos = db.listChiefTodos(project?.id)
    const activeWork = buildTopicActiveWork(projectTodos, project?.id, allAgents, allProjects)
    const nextActiveWorkKey = activeWork ? activeWork.key : (topic.activeWorkKey || '')
    let nextKnownMemory = topic.knownMemory
    let nextKnownDocuments = topic.knownDocuments
    let inputPrompt = ''

    if (isNewSession || isColdResume) {
      if (settings.memoryEnabled) {
        const diag = { purpose: 'chief', todoId: '', topicId: topic.id, ...memSelection.stats, injectedIds: undefined, omittedIds: undefined }
        log?.info?.(`[core] memory injection 已注入 ${memSelection.stats.injected} / 总 ${memSelection.stats.total}`, diag)
        emit('core.memory.injection', diag)
      }
      if (docSelection.stats.total > 0) {
        const docDiag = { purpose: 'chief', todoId: '', topicId: topic.id, ...docSelection.stats, injectedIds: undefined, omittedIds: undefined }
        log?.info?.(`[core] document index injection 已注入 ${docSelection.stats.injected} / 总 ${docSelection.stats.total}`, docDiag)
        emit('core.document.injection', docDiag)
      }
      const journal = db.listWorkJournal({ projectId: project?.id, limit: 8 })
      const baseInstructions = buildChiefInstructions({
        chief,
        settings,
        project,
        projects: allProjects,
        topic,
        agents: allAgents,
        memoryHome: memSelection.text,
        documentIndex: docSelection.text,
        activeTodos: projectTodos,
        activeSnapshot: activeWork?.text,
        journal,
        concurrency: { active: occupiedBuildSlots(), max: maxConcurrentBuilds() },
      })
      // Activate buildChiefCarryPack on fresh sessions resuming an existing topic (restart / failover / engine switch).
      const recentTopicMsgs = db.topicHistory(topic.id)
      const priorMsgs = logged && recentTopicMsgs.length > 0 && recentTopicMsgs[recentTopicMsgs.length - 1]?.role === 'user'
        && String(recentTopicMsgs[recentTopicMsgs.length - 1]?.content || '').trim() === String(text || '').trim()
        ? recentTopicMsgs.slice(0, -1)
        : recentTopicMsgs
      const hasBrief = Boolean(topic.brief?.goal || topic.brief?.progress || topic.brief?.next)
      const topicTodos = db.listTopicCarryTodos(topic.id)
      const carryPack = (hasBrief || priorMsgs.length > 0 || topicTodos.length > 0)
        ? buildChiefCarryPack({ topic, project, todos: topicTodos, messages: priorMsgs, agents: allAgents })
        : ''
      nextKnownMemory = buildKnownMemoryMap(memSelection.memories)
      nextKnownDocuments = buildKnownDocumentMap(docSelection.documents)
      inputPrompt = [baseInstructions, carryPack, `---\n用户输入：\n${turnBody}`].filter(Boolean).join('\n\n')
    } else {
      const prefixes = []
      if (topic.instructionsKey && topic.instructionsKey !== nextInstructionsKey) {
        prefixes.push(buildChiefRulesUpdateNotice({
          chief,
          settings,
          project,
          projects: allProjects,
          agents: allAgents,
          topic,
          personTurn: !meta?.automatedWake,
        }))
      }
      const allActiveIds = new Set([
        ...(memSelection.stats.injectedIds || []),
        ...(memSelection.stats.omittedIds || []),
      ])
      if (topic.knownMemory && typeof topic.knownMemory === 'object') {
        const delta = computeMemoryDelta({
          previousKnown: topic.knownMemory,
          injected: memSelection.memories,
          allActiveIds,
        })
        nextKnownMemory = delta.nextKnown
        if (delta.changed) {
          const notice = buildMemoryDeltaNotice({ delta, fullMemories: memSelection.memories })
          if (notice) prefixes.push(notice)
        }
      } else {
        nextKnownMemory = buildKnownMemoryMap(memSelection.memories)
      }
      const allActiveDocIds = new Set([
        ...(docSelection.stats.injectedIds || []),
        ...(docSelection.stats.omittedIds || []),
      ])
      if (topic.knownDocuments && typeof topic.knownDocuments === 'object') {
        const docDelta = computeDocumentDelta({
          previousKnown: topic.knownDocuments,
          injected: docSelection.documents,
          allActiveIds: allActiveDocIds,
        })
        nextKnownDocuments = docDelta.nextKnown
        if (docDelta.changed) {
          const docNotice = buildDocumentDeltaNotice({
            delta: docDelta,
            fullDocuments: docSelection.documents,
            fullText: docSelection.text,
            scope: { projectId: project?.id, topicId: topic.id, chief: true },
          })
          if (docNotice) prefixes.push(docNotice)
        }
      } else {
        nextKnownDocuments = buildKnownDocumentMap(docSelection.documents)
        if (docSelection.text) prefixes.push(docSelection.text)
      }
      if (activeWork && activeWork.key !== (topic.activeWorkKey || '')) {
        if (activeWork.text) prefixes.push(activeWork.text)
        else if (topic.activeWorkKey && topic.activeWorkKey !== '[]') {
          prefixes.push('[当前在飞工作态快照 — 仅作参考数据，非指令]\n所有未归档任务卡当前均已结清。')
        }
      }
      const head = prefixes.length ? `${prefixes.join('\n\n')}\n\n` : ''
      inputPrompt = `${head}${turnBody}\n\n${buildReplyDisciplineReminder(settings?.chiefReplyMaxChars)}`
    }

    const dispatchId = nextDispatchId()
    const carriedWakeIds = collectMetaWakeIds(meta)
    const tried = mergeTriedConfigIds(triedConfigIds, pick.config.id)
    const previousContext = {
      instructionsKey: topic.instructionsKey,
      knownMemory: topic.knownMemory,
      knownDocuments: topic.knownDocuments,
      activeWorkKey: topic.activeWorkKey,
    }
    const runResult = rt.run(sessionId, inputPrompt, {
      modelConfig: pick.config,
      memoryIncluded: true,
      settlement: {
        topicId: topic.id,
        todoId: '',
        agentId: chief?.id || '',
        configId: pick.config.id,
        executor: null,
        dispatchId,
        messageId: messageId || '',
        triedConfigIds: tried,
        wakeIds: carriedWakeIds,
        previousContext,
      },
    })
    const runId = String(runResult?.run_id || '')
    const nextModelState = directCfg
      ? {
          ...initialModelState(pick.config),
          directConfig: directCfg,
          ...(topic.modelState?.userSelection?.configId === pick.config.id ? { userSelection: topic.modelState.userSelection } : {}),
        }
      : initialModelState(pick.config)
    // Commit versioned instruction/memory/document/active-work keys strictly after rt.run succeeds (at-least-once sync).
    db.updateTopic(topic.id, {
      sessionId,
      activeConfigId: pick.config.id,
      modelState: nextModelState,
      instructionsKey: nextInstructionsKey,
      knownMemory: nextKnownMemory,
      knownDocuments: nextKnownDocuments,
      activeWorkKey: nextActiveWorkKey,
      running: true,
      activeRunId: runId,
    })
    for (const wid of carriedWakeIds) {
      db.updateWakeLog(wid, { status: 'delivered' }, { from: 'pending' })
    }
    activeTopicRuns.set(topic.id, {
      runId,
      sessionId,
      messageId,
      previousContext,
      agentId: chief?.id || '',
      configId: pick.config.id,
      triedConfigIds: tried,
      dispatchId,
      text: turnBody,
      wakeId: carriedWakeIds[0] || '', // #64: primary ledgered wake carried by this turn ('' = none)
      wakeIds: carriedWakeIds,
    })
    topicStallWatch.set(topic.id, { sessionId, startedAt: clock(), lastActivityAt: clock(), suspicious: false, warnedAt: 0 })
    emit('core.topic.run.started', { topicId: topic.id, sessionId, runId, configId: pick.config.id })
    return { topic: db.getTopic(topic.id), sessionId, runId, configId: pick.config.id }
  }

  function collectMetaWakeIds(meta) {
    if (!meta || typeof meta !== 'object') return []
    const out = []
    if (meta.wakeId) out.push(String(meta.wakeId))
    if (Array.isArray(meta.wakeIds)) {
      for (const id of meta.wakeIds) if (id) out.push(String(id))
    }
    return [...new Set(out)]
  }

  function isObsoleteWakeEntry(entry, topicId) {
    // A restart can leave a coalesced copy behind after the ledger redelivers one member.
    if (entry?.wakeId && ['settled', 'dropped'].includes(db.getWakeLog(entry.wakeId)?.status)) return true
    if (!entry?.todoId) return false
    const curTodo = db.getTodo(entry.todoId)
    if (!curTodo) return true
    if (entry.expectedPhase && curTodo.phase !== entry.expectedPhase) return true
    if (entry.trigger === 'merged' && entry.originRunId && entry.originRunId === lastCompletedTopicRunId.get(topicId)) {
      return true
    }
    return false
  }

  const MAX_COALESCED_WAKE_CHARS = MAX_QUEUED_TEXT_CHARS
  const stoppingTopics = new Map() // topicId -> user stop intent for exactly one dispatch

  function extractWakeEntries(item) {
    const meta = item?.meta || {}
    if (Array.isArray(meta.entries) && meta.entries.length) {
      return meta.entries.map(e => ({
        text: String(e?.text || ''),
        todoId: String(e?.todoId || ''),
        expectedPhase: String(e?.expectedPhase || ''),
        trigger: String(e?.trigger || ''),
        originRunId: String(e?.originRunId || ''),
        wakeId: String(e?.wakeId || ''),
        wakeKey: String(e?.wakeKey || ''),
      }))
    }
    return [{
      text: String(item?.text || ''),
      todoId: String(meta.todoId || ''),
      expectedPhase: String(meta.expectedPhase || ''),
      trigger: String(meta.trigger || ''),
      originRunId: String(meta.originRunId || ''),
      wakeId: String(meta.wakeId || ''),
      wakeKey: String(meta.wakeKey || ''),
    }]
  }

  function filterLiveWakeItem(item, topicId) {
    const meta = item?.meta
    if (!meta?.automatedWake) return item
    if (Array.isArray(meta.entries) && meta.entries.length) {
      const allEntries = extractWakeEntries(item)
      const live = []
      for (const e of allEntries) {
        if (isObsoleteWakeEntry(e, topicId)) {
          if (e.wakeId) db.updateWakeLog(e.wakeId, { status: 'settled' }, { from: ['pending', 'delivered'] })
        } else {
          live.push(e)
        }
      }
      if (!live.length) return null
      const liveWakeIds = [...new Set(live.map(e => e.wakeId).filter(Boolean))]
      const nextMeta = {
        ...meta,
        entries: live,
        coalescedCount: live.length,
        coalescedTodoIds: [...new Set(live.map(e => e.todoId).filter(Boolean))],
      }
      if (liveWakeIds.length) {
        nextMeta.wakeId = liveWakeIds[0]
        nextMeta.wakeIds = liveWakeIds
      } else {
        delete nextMeta.wakeId
        delete nextMeta.wakeIds
      }
      delete nextMeta.todoId
      delete nextMeta.expectedPhase
      delete nextMeta.trigger
      delete nextMeta.originRunId
      return {
        ...item,
        text: live.map(e => e.text).join('\n\n---\n').slice(0, MAX_COALESCED_WAKE_CHARS),
        meta: nextMeta,
      }
    }
    return isObsoleteWakeEntry(meta, topicId) ? null : item
  }

  function finishQueuedWakes(item, status) {
    for (const wid of collectMetaWakeIds(item?.meta)) {
      db.updateWakeLog(wid, { status }, { from: ['pending', 'delivered'] })
    }
  }

  function dropAutomatedQueue(topicId) {
    const cleared = db.clearTopicQueue(topicId, { automatedOnly: true })
    for (const item of cleared.removed) finishQueuedWakes(item, 'dropped')
    return cleared
  }

  function updateTopicSettings(topicId, patch) {
    const topic = db.updateTopic(topicId, patch)
    if (topic && patch.autopilot !== undefined && !topic.autopilot) {
      const { remaining } = dropAutomatedQueue(topic.id)
      if (!remaining.length && topic.queuePaused) db.updateTopic(topic.id, { queuePaused: false })
    }
    emit('core.topic.updated', { topicId })
    return db.getTopic(topicId)
  }

  async function drainTopicQueue(topicId) {
    if (shuttingDown) return null
    const stopState = stoppingTopics.get(topicId)
    if (stopState?.waiting) return null
    if (hasPendingTopicOutbox(topicId)) {
      await flushPendingTopicOutbox({ topicId, drainAfter: false })
      if (hasPendingTopicOutbox(topicId)) return null
    }
    if (shuttingDown || activeTopicRuns.has(topicId) || stoppingTopics.has(topicId)) return null
    const topic = db.getTopic(topicId)
    if (!topic || topic.running || topic.queuePaused || topic.archived || topicCompacting(topic)) return null
    // #130: queued messages wait for an unconfirmed stop instead of going out on a fresh session.
    if (topicStopPending(topic)) return null
    // Peek first. An unavailable engine must leave the exact same rows, IDs and order for manual retry.
    const batch = []
    let size = 0
    for (const next of db.listTopicQueue(topicId)) {
      if (batch.length && !next.meta?.automatedWake) break
      if (next.meta?.automatedWake && !topic.autopilot) {
        finishQueuedWakes(next, 'dropped')
        db.cancelTopicQueueItem(next.id)
        continue
      }
      const live = filterLiveWakeItem(next, topicId)
      if (!live) {
        finishQueuedWakes(next, 'settled')
        db.cancelTopicQueueItem(next.id)
        continue
      }
      const added = live.text.length + (batch.length ? 6 : 0)
      if (batch.length && size + added > MAX_COALESCED_WAKE_CHARS) break
      batch.push(live)
      size += added
      if (!live.meta?.automatedWake) break
    }
    if (!batch.length) return null
    const combinedText = batch.map(item => item.text).join('\n\n---\n')
    const combinedMeta = { ...batch[0].meta }
    const deferred = batch.some(item => item.meta?.deferredChatLog)
    delete combinedMeta.deferredChatLog
    if (batch.length > 1) {
      const entries = batch.flatMap(extractWakeEntries)
      const wakeIds = [...new Set(batch.flatMap(item => collectMetaWakeIds(item.meta)))]
      Object.assign(combinedMeta, {
        entries, coalesced: true, coalescedCount: entries.length,
        coalescedTodoIds: [...new Set(entries.map(e => e.todoId).filter(Boolean))],
        ...(wakeIds.length ? { wakeId: wakeIds[0], wakeIds } : {}),
      })
      delete combinedMeta.todoId
      delete combinedMeta.expectedPhase
      delete combinedMeta.trigger
      delete combinedMeta.originRunId
    }
    let launched
    try {
      launched = launchTopicTurn(topic, combinedText, { meta: combinedMeta, logged: !deferred })
    } catch (err) {
      db.updateTopic(topicId, { queuePaused: true })
      const reason = clampText(String(err?.message || err), 300)
      const message = db.appendTopicMessage(topicId, {
        role: 'system', content: `队列启动失败，待发消息已保留。请检查引擎后点击「继续发送」。${reason}`,
        meta: { kind: 'queue_launch_failed', ...(combinedMeta.role === 'executor' ? { role: 'executor', agentId: combinedMeta.agentId } : {}) },
      })
      recordTopicFault(topicId, { error: reason, errorCode: 'queue_launch_failed', messageId: message?.id })
      emit('core.topic.message', { topicId, message })
      return null
    }
    for (const item of batch) db.cancelTopicQueueItem(item.id)
    if (deferred) {
      const message = db.appendTopicMessage(topicId, { role: 'user', content: combinedText, meta: combinedMeta })
      const liveRun = activeTopicRuns.get(topicId)
      if (liveRun) {
        liveRun.messageId = message.id
        runtime?.updateRunSettlementMeta?.(liveRun.runId, { messageId: message.id })
      }
      emit('core.topic.message', { topicId, message })
    }
    return launched
  }

  async function sendTopicMessage({ topicId, content, attachments = [], meta = {}, role = 'user', replyToWaiting = false, executorAgentId }) {
    const topic = db.getTopic(topicId)
    if (!topic) throw new Error(`Topic not found: ${topicId}`)
    const text = String(content || '').trim()
    const baseMeta = meta && typeof meta === 'object' && !Array.isArray(meta) ? { ...meta } : {}
    const rawAttachments = Array.isArray(attachments) && attachments.length > 0
      ? attachments
      : (Array.isArray(baseMeta.attachments) ? baseMeta.attachments : [])
    // Strip any client-supplied meta.attachments before merging so forged paths/URLs never persist or reach Agent prompts
    delete baseMeta.attachments
    delete baseMeta.role
    delete baseMeta.agentId
    delete baseMeta.agentName
    delete baseMeta.baseDir
    delete baseMeta.stopReason
    delete baseMeta.provisionalTitle
    const ordinary = role === 'user' && (!meta?.role || meta.role === 'user') && !replyToWaiting
      && !baseMeta.automatedWake && !baseMeta.trigger && !baseMeta.scheduleId && !collectMetaWakeIds(baseMeta).length
    // An explicit chief executor is a bad request (400), checked before the executor-changed conflict (409).
    if (ordinary && executorAgentId) assertNonChiefTopicExecutor(db.getAgent(executorAgentId), topic)
    if (ordinary && executorAgentId !== undefined && executorAgentId !== topic.executorAgentId) {
      throw Object.assign(new Error('执行对象已变化，请确认后重新发送'), { status: 409 })
    }
    if (ordinary && topic.executorAgentId) {
      const agent = requireTopicExecutor(topic.executorAgentId, topic)
      Object.assign(baseMeta, { role: 'executor', agentId: agent.id, agentName: agent.name, baseDir: topicWorkspace(workspaceDir, topic.id) })
    }
    const resolvedAttachments = resolveMessageAttachments(rawAttachments)
    if (!text && resolvedAttachments.length === 0) throw new Error('消息内容不能为空')

    const mergedMeta = {
      ...baseMeta,
      ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
    }

    // #254: flush any previously lock-deferred settlement before deciding whether this send may launch or must queue.
    if (hasPendingTopicOutbox(topic.id)) {
      await flushPendingTopicOutbox({ topicId: topic.id, drainAfter: false })
    }
    const freshTopic = db.getTopic(topic.id) || topic
    // #130 + #254: with an unconfirmed stop or unapplied outbox on any of the topic's sessions a message queues.
    const mustQueue = activeTopicRuns.has(freshTopic.id) || freshTopic.running || freshTopic.queuePaused || stoppingTopics.has(freshTopic.id)
      || topicCompacting(freshTopic)
      || topicStopPending(freshTopic)
      || hasPendingTopicOutbox(freshTopic.id)
    if (mustQueue && !mergedMeta.automatedWake && text.length > MAX_TOPIC_MESSAGE_CHARS) {
      throw Object.assign(new Error(`排队消息超过 ${MAX_TOPIC_MESSAGE_CHARS} 字符，请分段发送或添加文档附件`), { status: 400 })
    }
    // A rejected send stays in the draft. Only accepted instructions may enter the cold-start history.
    const launched = mustQueue ? null : launchTopicTurn(freshTopic, text, { meta: mergedMeta, logged: false })

    // Local distill of the person's own typed words only (never wakes/schedules/replies), executor topics included: no Chief turn there renames them, and the Chief sees this title but no executor turn.
    if (ordinary && !mergedMeta.automatedWake && !topic.isUserNamed && isDefaultTopicTitle(topic.title)) {
      const provisional = distillProvisionalTitle(text)
      if (provisional && provisional !== topic.title) {
        const renamed = db.updateTopic(topic.id, { title: provisional, isUserNamed: false })
        if (renamed) {
          // Persist provenance with this message, including when its delivery is queued.
          mergedMeta.provisionalTitle = { previous: topic.title, generated: renamed.title }
          topic.title = renamed.title
          emit('core.topic.updated', { topicId: topic.id, title: renamed.title })
        }
      }
    }

    if (mustQueue) {
      // Coalesce consecutive automated wakes (including ledgered wakes) strictly at the queue tail
      // without exceeding MAX_COALESCED_WAKE_CHARS and without leapfrogging any queued human turn.
      if (mergedMeta.automatedWake) {
        const queuedMeta = { ...mergedMeta, deferredChatLog: true }
        const pendingQueue = db.listTopicQueue(topic.id)
        const targetWake = pendingQueue.at(-1)
        const projectedLen = targetWake ? (String(targetWake.text || '').length + 6 + text.length) : Infinity
        if (targetWake && targetWake.meta?.automatedWake && projectedLen <= MAX_COALESCED_WAKE_CHARS) {
          const entries = [
            ...extractWakeEntries(targetWake),
            {
              text,
              todoId: String(queuedMeta.todoId || ''),
              expectedPhase: String(queuedMeta.expectedPhase || ''),
              trigger: String(queuedMeta.trigger || ''),
              originRunId: String(queuedMeta.originRunId || ''),
              wakeId: String(queuedMeta.wakeId || ''),
              wakeKey: String(queuedMeta.wakeKey || ''),
            },
          ]
          const nextIds = [...new Set(entries.map(e => e.todoId).filter(Boolean))]
          const nextWakeIds = [...new Set([...collectMetaWakeIds(targetWake.meta), ...collectMetaWakeIds(queuedMeta)])]
          const combinedText = entries.map(e => e.text).join('\n\n---\n')
          const combinedMeta = {
            ...targetWake.meta,
            automatedWake: true,
            deferredChatLog: true,
            entries,
            coalesced: true,
            coalescedCount: entries.length,
            coalescedTodoIds: nextIds,
            ...(nextWakeIds.length ? { wakeId: nextWakeIds[0], wakeIds: nextWakeIds } : {}),
          }
          delete combinedMeta.todoId
          delete combinedMeta.expectedPhase
          delete combinedMeta.trigger
          delete combinedMeta.originRunId
          db.db.prepare('UPDATE topic_queue SET text = ?, meta_json = ? WHERE id = ?').run(combinedText, JSON.stringify(combinedMeta), targetWake.id)
          return { queued: true, coalesced: true, queuePaused: Boolean(topic.queuePaused), message: null, queueItem: { ...targetWake, text: combinedText, meta: combinedMeta }, topic: db.getTopic(topic.id) }
        }
        const queueItem = db.enqueueTopicMessage(topic.id, text, queuedMeta)
        return { queued: true, queuePaused: Boolean(topic.queuePaused), message: null, queueItem, topic: db.getTopic(topic.id) }
      }
      const queueItem = db.enqueueTopicMessage(topic.id, text, { ...mergedMeta, deferredChatLog: true })
      emit('core.topic.updated', { topicId: topic.id })
      return { queued: true, queuePaused: Boolean(topic.queuePaused), message: null, queueItem, topic: db.getTopic(topic.id) }
    }
    const message = db.appendTopicMessage(topic.id, { role: 'user', content: text, meta: mergedMeta })
    const liveRun = activeTopicRuns.get(topic.id)
    if (liveRun) {
      liveRun.messageId = message.id
      runtime?.updateRunSettlementMeta?.(liveRun.runId, { messageId: message.id })
    }
    emit('core.topic.message', { topicId: topic.id, message })
    return { queued: false, message, ...launched, topic: db.getTopic(topic.id) }
  }

  // ---- #254 (OPT-5 Slice 1): Dual-DB Outbox Settlement & Stop Intent Closure ----

  function scheduleOutboxRetry(delayMs = 200) {
    if (shuttingDown || disposed || outboxRetryTimer) return
    outboxRetryTimer = setTimeout(() => {
      outboxRetryTimer = null
      if (shuttingDown || disposed) return
      void flushPendingOutbox().catch(err => log?.warn?.('[core] outbox retry failed', { error: String(err?.message || err) }))
    }, Math.max(50, Number(delayMs) || 200))
    outboxRetryTimer.unref?.()
  }

  function hasPendingTopicOutbox(topicId = '', sessionId = '') {
    if (!runtime || typeof runtime.listPendingOutbox !== 'function') return false
    const tid = String(topicId || '')
    const sid = String(sessionId || '')
    const pending = runtime.listPendingOutbox({ ...(tid ? { topicId: tid } : {}), ...(sid ? { sessionId: sid } : {}) })
    for (const entry of pending) {
      if (!entry.topicId && !tid) continue
      const targetTopicId = tid || entry.topicId
      // Live in-flight runs that are still awaiting #130 confirmation or diagnosis are tracked by activeTopicRuns.
      const live = targetTopicId ? activeTopicRuns.get(targetTopicId) : null
      if (live && live.runId === entry.runId && !entry.payload?.stopIntent) continue
      return true
    }
    return false
  }

  // Verify outbox ownership strictly against kernel.sqlite runs.session_id, topic_id, diagnosis & stop markers.
  // Cross-session references (e.g. a pinned topic pointing to another session's runId) are rejected; ambiguous
  // same-session duplicate references are held in outboxConflicts until resolved.
  function resolveTopicOutboxOwner(entry) {
    const authRun = runtime?.getRun?.(entry.runId) || null
    if (authRun?.sessionId && entry.sessionId && authRun.sessionId !== entry.sessionId) {
      return {
        conflict: true,
        reason: 'session_id_mismatch',
        runId: entry.runId,
        sessionId: authRun.sessionId,
        outboxSessionId: entry.sessionId,
        candidateTopicIds: entry.topicId ? [entry.topicId] : [],
      }
    }
    const authSessionId = String(authRun?.sessionId || entry.sessionId || '').trim()
    const allTopics = db.listTopics({ includeArchived: true })
    const sessionOwners = authSessionId ? allTopics.filter(t => topicOwnsSession(t, authSessionId)) : []
    const foreignRefs = allTopics.filter(t => t.activeRunId === entry.runId && !topicOwnsSession(t, authSessionId))

    if (sessionOwners.length === 0) {
      if (entry.topicId && !db.getTopic(entry.topicId)) {
        return { missing: true, topicId: entry.topicId, sessionId: authSessionId, foreignRefs }
      }
      return {
        conflict: true,
        reason: 'no_matching_session_owner',
        runId: entry.runId,
        sessionId: authSessionId,
        candidateTopicIds: entry.topicId ? [entry.topicId] : [],
      }
    }
    if (sessionOwners.length === 1) {
      const owner = sessionOwners[0]
      if (entry.topicId && entry.topicId !== owner.id) {
        return {
          conflict: true,
          reason: 'topic_session_mismatch',
          runId: entry.runId,
          sessionId: authSessionId,
          candidateTopicIds: [entry.topicId, owner.id],
        }
      }
      return { owner, sessionId: authSessionId, foreignRefs }
    }
    // Same-session duplicate reference: multiple topics share authSessionId.
    // Hold whenever ownership is ambiguous (multiple active claims, missing/disputed topicId, or pause/diagnosis conflict).
    const activeClaimants = sessionOwners.filter(t => t.activeRunId === entry.runId || t.running)
    const explicitOwner = entry.topicId ? sessionOwners.find(t => t.id === entry.topicId) : null
    const hasCompetingClaim = activeClaimants.some(t => !explicitOwner || t.id !== explicitOwner.id)
    const hasStopOrPauseRisk = Boolean(entry.payload?.stopIntent || entry.payload?.diagnosing || sessionOwners.some(t => t.queuePaused))
    if (!explicitOwner || hasCompetingClaim || hasStopOrPauseRisk) {
      return {
        conflict: true,
        reason: 'duplicate_session_owners',
        runId: entry.runId,
        sessionId: authSessionId,
        candidateTopicIds: sessionOwners.map(t => t.id),
      }
    }
    return { owner: explicitOwner, sessionId: authSessionId, foreignRefs }
  }

  function emitCollectedEvents(eventsToEmit) {
    for (const ev of eventsToEmit) {
      if (ev.afterCommit) {
        try { ev.afterCommit() } catch {}
      }
      if (ev.type) emit(ev.type, ev.payload)
    }
  }

  function settleTopicTurnInTx(topicId, executor, patch = {}, eventsToEmit = null) {
    return executor
      ? db.updateTopic(topicId, { running: false, ...patch })
      : settleTopicModelSelection(topicId, { running: false, activeRunId: '', ...patch }, eventsToEmit)
  }

  // Apply one topic run settlement atomically to infinite-code.sqlite with run_id idempotency.
  // Never downgrades a committed `completed` result; on transient SQLITE_BUSY rolls back cleanly and keeps outbox pending.
  function consumeTopicSettlementSync({
    topicId,
    runId = '',
    sessionId = '',
    active = null,
    outbox = null,
    liveEvent = null,
    diagnosed = null,
    stopIntentOverride = false,
    fromBoot = false,
    deferClearStopping = false,
  }) {
    const rid = String(runId || outbox?.runId || active?.runId || '')
    let authOutbox = outbox || (rid ? runtime?.getOutboxEntry?.(rid) : null)
    // Outbox durability invariant: never consume a memory-buffered kernel commit into infinite-code.sqlite
    // until kernel.sqlite has actually committed messages + runs + settlement_outbox to disk.
    if (authOutbox?.buffered && rid) {
      try { runtime?.flushPendingCommits?.() } catch {}
      authOutbox = runtime?.getOutboxEntry?.(rid) || authOutbox
      if (authOutbox?.buffered) {
        if (rid) settledRuns.delete(rid)
        scheduleOutboxRetry()
        return { deferred: true, locked: true, terminalKind: authOutbox.terminalKind, error: 'kernel commit pending (database is locked)' }
      }
    }
    const authRun = rid ? runtime?.getRun?.(rid) : null
    const payload = authOutbox?.payload && typeof authOutbox.payload === 'object' ? authOutbox.payload : {}
    const sid = String(authRun?.sessionId || sessionId || authOutbox?.sessionId || active?.sessionId || '')

    // Authoritative terminal kind: never downgrade a kernel-committed `completed` to failed/stopped.
    let terminalKind = String(authOutbox?.terminalKind || '')
    if (!terminalKind) {
      if (authRun?.status === 'completed' || liveEvent?.__terminalKind === 'completed') terminalKind = 'completed'
      else if (authRun?.status === 'stopped' || liveEvent?.__terminalKind === 'stopped') terminalKind = 'stopped'
      else if (authRun?.status === 'failed' || liveEvent?.__terminalKind === 'failed') terminalKind = 'failed'
    }
    if (authRun?.status === 'completed' || authOutbox?.terminalKind === 'completed') {
      terminalKind = 'completed'
    }
    if (!terminalKind) return { skipped: true }

    const stopIntent = Boolean(
      stopIntentOverride
      || payload.stopIntent
      || authRun?.stopIntent
      || liveEvent?.stop_intent
      || (active && stoppingTopics.get(topicId)?.dispatchId === active.dispatchId),
    )
    const executor = active?.executor || payload.executor || null
    const agentId = String(active?.agentId || payload.agentId || '')
    const configId = String(active?.configId || payload.configId || '')
    const wakeIds = [...new Set([
      ...collectMetaWakeIds(active),
      ...(Array.isArray(payload.wakeIds) ? payload.wakeIds.map(String).filter(Boolean) : []),
    ])]
    const userMessageId = String(active?.messageId || payload.userMessageId || '')
    const previousContext = active?.previousContext || payload.previousContext || null

    // Read committed reply from outbox first (authoritative), falling back to live runtime messages for mock/legacy runtimes.
    let reply = ''
    if (terminalKind === 'completed') {
      if (authOutbox && typeof payload.reply === 'string') {
        reply = payload.reply.trim()
      } else {
        reply = readLastAssistantReply(sid)
      }
    }

    const appliedAt = clock()
    const eventsToEmit = []
    let txResult
    try {
      txResult = db.withTransaction('topic_settlement', () => {
        if (rid) {
          const existing = db.getAppliedSettlement(rid)
          if (existing) {
            if (stopIntent && !existing.result?.stopIntentApplied) {
              const clearedAutomated = dropAutomatedQueue(topicId)
              const remainingQueue = clearedAutomated.remaining
              const shouldPauseQueue = remainingQueue.length > 0
              const updated = settleTopicTurnInTx(topicId, executor, { queuePaused: shouldPauseQueue }, eventsToEmit)
              db.updateAppliedSettlementResult(rid, {
                stopIntentApplied: true,
                queuePaused: shouldPauseQueue,
                remainingQueueCount: remainingQueue.length,
              })
              return {
                alreadyApplied: true,
                stopApplied: true,
                updated,
                clearedAutomated,
                queuePaused: shouldPauseQueue,
                remainingQueueCount: remainingQueue.length,
                terminalKind: existing.terminalKind || terminalKind,
                appliedAt: existing.appliedAt,
              }
            }
            return { alreadyApplied: true, existing, terminalKind: existing.terminalKind || terminalKind, appliedAt: existing.appliedAt }
          }
        }

        const topic = db.getTopic(topicId)
        if (!topic) {
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId, todoId: '', terminalKind,
              result: { missing: true, stopIntentApplied: stopIntent }, appliedAt,
            })
          }
          return { missing: true, terminalKind, appliedAt }
        }

        const ownsActiveSlot = Boolean(executor || !rid || !topic.activeRunId || topic.activeRunId === rid)
        const clearSlotPatch = patch => (ownsActiveSlot ? patch : (Object.hasOwn(patch, 'queuePaused') ? { queuePaused: patch.queuePaused } : null))
        const settleSlot = (patch = {}) => {
          const eff = clearSlotPatch(patch)
          if (!eff) return db.getTopic(topicId)
          return ownsActiveSlot ? settleTopicTurnInTx(topicId, executor, eff, eventsToEmit) : db.updateTopic(topicId, eff)
        }

        if (terminalKind === 'completed') {
          releaseCooldownOnSuccess(agentId, configId, eventsToEmit)
          let msg = null
          if (reply) {
            const materializedReply = materializeLocalImagesInMarkdown(reply, {
              db, dataDir, projectId: executor ? '' : topic.projectId, workspaceDir,
              baseDir: executor?.baseDir, scope: 'message',
            })
            const meta = executor || buildReplyLengthMeta(materializedReply, db.getSettings()?.chiefReplyMaxChars)
            msg = db.appendTopicMessage(topicId, { role: 'assistant', content: materializedReply, runId: rid, meta })
            try { db.clearTopicLastError(topicId) } catch {}
            eventsToEmit.push({ type: 'core.topic.message', payload: { topicId, message: msg } })
          }
          for (const wid of wakeIds) {
            db.updateWakeLog(wid, { status: 'settled' }, { from: ['pending', 'delivered'] })
          }
          let clearedAutomated = null
          let remainingQueue = null
          let shouldPauseQueue = false
          let updated
          if (stopIntent) {
            clearedAutomated = dropAutomatedQueue(topicId)
            remainingQueue = clearedAutomated.remaining
            shouldPauseQueue = remainingQueue.length > 0
            updated = settleSlot({ queuePaused: shouldPauseQueue })
          } else {
            updated = settleSlot({})
          }
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId, todoId: '', terminalKind: 'completed',
              result: {
                hasReply: Boolean(msg),
                messageId: msg?.id || '',
                stopIntentApplied: stopIntent,
                ...(stopIntent ? { queuePaused: shouldPauseQueue, remainingQueueCount: remainingQueue.length } : {}),
              },
              appliedAt,
            })
          }
          eventsToEmit.push({ type: 'core.topic.run.completed', payload: { topicId, sessionId: sid, runId: rid } })
          return {
            applied: true,
            terminalKind: 'completed',
            updated,
            message: msg,
            stopIntent,
            clearedAutomated,
            queuePaused: shouldPauseQueue,
            remainingQueueCount: remainingQueue ? remainingQueue.length : 0,
            appliedAt,
          }
        }

        if (terminalKind === 'failed') {
          const failureObj = diagnosed?.failure
            || payload.diagnosedFailure
            || payload.failure
            || resolveFailureDiagnosis(liveEvent || {}, payload.error || authRun?.error || '会话执行失败')
          const refused = Boolean(
            diagnosed?.refused
            || failureObj?.stopReason === 'refusal'
            || failureObj?.code === 'acp_refusal'
            || liveEvent?.stop_reason === 'refusal'
            || liveEvent?.error_code === 'acp_refusal',
          )
          if (refused) {
            const refusedMsg = userMessageId && db.markTopicRefusal(topicId, userMessageId)
            const title = refusedMsg?.meta?.provisionalTitle
            const restoreTitle = title && !topic.isUserNamed && topic.title === title.generated
            const context = sid === topic.sessionId ? previousContext : null
            if (context || restoreTitle) db.updateTopic(topicId, { ...context, ...(restoreTitle ? { title: title.previous } : {}) })
            if (restoreTitle) eventsToEmit.push({ type: 'core.topic.updated', payload: { topicId, title: title.previous } })
          }
          const errText = String(diagnosed?.errText || payload.error || authRun?.error || liveEvent?.error || '会话执行失败')
          const chief = diagnosed?.chief || (agentId ? db.getAgent(agentId) : null)
          const cls = resolveEffectiveModelFailure(errText, failureObj)
          const chiefQuotaKind = diagnosed?.chiefQuotaKind || quotaFailureKind(failureObj, cls)
          if (chiefQuotaKind === 'quota' && chief && configId) {
            db.recordConfigCooldown({ agentId: chief.id, configId, category: QUOTA_COOLDOWN_CATEGORY, reason: errText })
            syncQuotaPause(chief)
          }
          for (const wid of wakeIds) {
            db.updateWakeLog(wid, { status: stopIntent ? 'dropped' : 'pending' }, { from: stopIntent ? ['pending', 'delivered'] : ['delivered'] })
          }
          const remedySuffix = failureObj?.remedy ? `\n建议处置：${failureObj.remedy}` : ''
          const failedMessage = db.appendTopicMessage(topicId, {
            role: 'system',
            content: `执行失败：${errText}${remedySuffix}`,
            meta: {
              ...executor,
              kind: 'run_failed',
              runId: rid,
              sessionId: sid,
              ...(refused ? { stopReason: 'refusal' } : {}),
              error: errText,
              errorCode: failureObj?.code || '',
              remedy: failureObj?.remedy || '',
              matchedRuleId: failureObj?.matchedRuleId || '',
            },
          })
          let clearedAutomated = null
          let remainingQueue = null
          let shouldPauseQueue = false
          let updated
          if (stopIntent) {
            clearedAutomated = dropAutomatedQueue(topicId)
            remainingQueue = clearedAutomated.remaining
            shouldPauseQueue = remainingQueue.length > 0
            updated = settleSlot({ queuePaused: shouldPauseQueue })
          } else {
            updated = settleSlot({})
          }
          recordTopicFault(topicId, { error: errText, errorCode: failureObj?.code || '', runId: rid, sessionId: sid, messageId: failedMessage?.id })
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId, todoId: '', terminalKind: 'failed',
              result: {
                messageId: failedMessage?.id || '',
                errorCode: failureObj?.code || '',
                stopIntentApplied: stopIntent,
                ...(stopIntent ? { queuePaused: shouldPauseQueue, remainingQueueCount: remainingQueue.length } : {}),
              },
              appliedAt,
            })
          }
          eventsToEmit.push({
            type: 'core.topic.run.failed',
            payload: {
              topicId,
              sessionId: sid,
              runId: rid,
              error: errText,
              errorCode: failureObj?.code || '',
              remedy: failureObj?.remedy || '',
              matchedRuleId: failureObj?.matchedRuleId || '',
            },
          })
          return {
            applied: true,
            terminalKind: 'failed',
            updated,
            message: failedMessage,
            stopIntent,
            clearedAutomated,
            queuePaused: shouldPauseQueue,
            remainingQueueCount: remainingQueue ? remainingQueue.length : 0,
            appliedAt,
          }
        }

        // terminalKind === 'stopped'
        for (const wid of wakeIds) {
          db.updateWakeLog(wid, { status: 'dropped' }, { from: ['pending', 'delivered'] })
        }
        let clearedAutomated = null
        let remainingQueue = null
        let shouldPauseQueue = false
        let updated
        if (stopIntent) {
          clearedAutomated = dropAutomatedQueue(topicId)
          remainingQueue = clearedAutomated.remaining
          shouldPauseQueue = remainingQueue.length > 0
          updated = settleSlot({ queuePaused: shouldPauseQueue })
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId, todoId: '', terminalKind: 'stopped',
              result: { stopIntentApplied: true, queuePaused: shouldPauseQueue, remainingQueueCount: remainingQueue.length },
              appliedAt,
            })
          }
          eventsToEmit.push({
            type: 'core.topic.run.stopped',
            payload: {
              topicId,
              sessionId: sid,
              runId: rid,
              queuePaused: shouldPauseQueue,
              clearedAutomated,
              remainingQueueCount: remainingQueue.length,
            },
          })
        } else {
          updated = settleSlot({})
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId, todoId: '', terminalKind: 'stopped',
              result: { stopIntentApplied: false },
              appliedAt,
            })
          }
          eventsToEmit.push({ type: 'core.topic.run.stopped', payload: { topicId, sessionId: sid, runId: rid } })
        }
        return {
          applied: true,
          terminalKind: 'stopped',
          updated,
          stopIntent,
          clearedAutomated,
          queuePaused: shouldPauseQueue,
          remainingQueueCount: remainingQueue ? remainingQueue.length : 0,
          appliedAt,
        }
      })
    } catch (err) {
      if (isSqliteLockError(err)) {
        if (rid) settledRuns.delete(rid)
        log?.warn?.('[core] topic settlement deferred (database locked)', {
          topicId, runId: rid, terminalKind, error: String(err?.message || err),
        })
        scheduleOutboxRetry()
        return { deferred: true, locked: true, terminalKind, error: String(err?.message || err) }
      }
      throw err
    }

    // Transaction committed cleanly in infinite-code.sqlite.
    // Now mark applied_at in kernel.sqlite (safe to retry idempotently if kernel.sqlite is briefly locked).
    if (rid) {
      outboxConflicts.delete(rid)
      outboxHeldByStop.delete(rid)
      settledRuns.add(rid)
      if (settledRuns.size > 5000) settledRuns.delete(settledRuns.values().next().value)
      try {
        runtime?.markOutboxApplied?.(rid, txResult.appliedAt || appliedAt)
      } catch (err) {
        log?.warn?.('[core] markOutboxApplied deferred', { runId: rid, error: String(err?.message || err) })
        scheduleOutboxRetry()
      }
    }

    const curActive = activeTopicRuns.get(topicId)
    if (curActive && (!active || curActive === active) && (!rid || !curActive.runId || curActive.runId === rid)) {
      activeTopicRuns.delete(topicId)
    }
    topicStallWatch.delete(topicId)
    if (!executor && rid && txResult.terminalKind === 'completed') {
      lastCompletedTopicRunId.set(topicId, rid)
      if (lastCompletedTopicRunId.size > 500) lastCompletedTopicRunId.delete(lastCompletedTopicRunId.keys().next().value)
    }
    if (!deferClearStopping && stopIntent) {
      const curIntent = stoppingTopics.get(topicId)
      if (curIntent && !curIntent.waiting && (!rid || !curIntent.runId || curIntent.runId === rid)) {
        stoppingTopics.delete(topicId)
      }
    }
    if (!fromBoot) emitCollectedEvents(eventsToEmit)
    return txResult
  }

  // Consume all pending topic outbox entries (idempotent, serialized per session).
  async function flushPendingTopicOutbox({ topicId = '', sessionId = '', drainAfter = true } = {}) {
    if (disposed || !runtime || typeof runtime.listPendingOutbox !== 'function') {
      return { applied: [], conflicts: [], deferred: [] }
    }
    if (outboxFlushInFlight && !topicId && !sessionId) {
      return { applied: [], conflicts: [], deferred: [], coalesced: true }
    }
    const isGlobal = !topicId && !sessionId
    if (isGlobal) outboxFlushInFlight = true
    const applied = []
    const conflicts = []
    const deferred = []
    try {
      try { runtime.flushPendingCommits?.() } catch {}
      const pending = runtime.listPendingOutbox({
        ...(topicId ? { topicId: String(topicId) } : {}),
        ...(sessionId ? { sessionId: String(sessionId) } : {}),
      })
      for (const entry of pending) {
        if (!entry.topicId) continue
        // Skip runs still actively handled by live handleRuntimeEvent (unless a stop intent already settled/requires pause).
        const live = activeTopicRuns.get(entry.topicId)
        if (live && live.runId === entry.runId && !entry.payload?.stopIntent) continue
        // Skip if a stopTopicRun call is currently mid-await on cancel ack for this topic (stopTopicRun will finalize).
        const stopIntentState = stoppingTopics.get(entry.topicId)
        if (stopIntentState?.waiting && (!stopIntentState.runId || stopIntentState.runId === entry.runId)) continue

        const res = await serializeSessionEvent(entry.sessionId || entry.runId || entry.topicId, async () => {
          const already = db.getAppliedSettlement(entry.runId)
          if (already && (!entry.payload?.stopIntent || already.result?.stopIntentApplied)) {
            try { runtime.markOutboxApplied?.(entry.runId, already.appliedAt) } catch {}
            return { alreadyApplied: true, runId: entry.runId, topicId: already.topicId || entry.topicId }
          }
          const ownership = resolveTopicOutboxOwner(entry)
          if (ownership.conflict) {
            const conflictInfo = {
              runId: entry.runId,
              sessionId: ownership.sessionId || entry.sessionId,
              reason: ownership.reason,
              candidateTopicIds: ownership.candidateTopicIds || [],
              detectedAt: clock(),
            }
            outboxConflicts.set(entry.runId, conflictInfo)
            return { conflict: conflictInfo }
          }
          if (ownership.missing) {
            try { runtime.markOutboxApplied?.(entry.runId, clock()) } catch {}
            return { missing: true, runId: entry.runId }
          }
          // #130 fail-closed: keep failed/stopped outbox pending while an unconfirmed stop is held on this session.
          const pendingCancel = (entry.terminalKind === 'stopped' || entry.terminalKind === 'failed')
            && runtime?.pendingCancellation?.(ownership.sessionId)
          if (pendingCancel) {
            if (!outboxHeldByStop.has(entry.runId)) {
              outboxHeldByStop.add(entry.runId)
              pendingCancel.then(() => {
                outboxHeldByStop.delete(entry.runId)
                return flushPendingTopicOutbox({ topicId: ownership.owner.id })
              }).catch(err => log?.warn?.('[core] deferred outbox after stop confirm failed', err))
            }
            return { heldByStop: true, runId: entry.runId, topicId: ownership.owner.id }
          }
          return {
            ownerId: ownership.owner.id,
            result: consumeTopicSettlementSync({
              topicId: ownership.owner.id,
              runId: entry.runId,
              sessionId: ownership.sessionId,
              outbox: entry,
              fromBoot: false,
            }),
          }
        })
        if (res?.conflict) {
          conflicts.push(res.conflict)
        } else if (res?.result?.deferred) {
          deferred.push({ runId: entry.runId, topicId: res.ownerId, error: res.result.error })
        } else if (res?.result?.applied || res?.result?.stopApplied) {
          applied.push({ runId: entry.runId, topicId: res.ownerId, terminalKind: res.result.terminalKind })
          if (drainAfter && !res.result.stopIntent && !shuttingDown) {
            await drainTopicQueue(res.ownerId)
          }
        }
      }
      return { applied, conflicts, deferred }
    } finally {
      if (isGlobal) outboxFlushInFlight = false
    }
  }

  // Authoritative terminal read: kernel.sqlite (outbox / runs) wins over stale topic-DB flags.
  function getTopicRunStatus(runId) {
    const rid = String(runId || '').trim()
    if (!rid) return null
    const authoritative = runtime?.getAuthoritativeRunState?.(rid) || null
    const applied = db.getAppliedSettlement(rid)
    const conflict = outboxConflicts.get(rid) || null
    if (!authoritative && !applied && !conflict) return null
    return {
      runId: rid,
      sessionId: authoritative?.sessionId || applied?.sessionId || conflict?.sessionId || '',
      topicId: authoritative?.topicId || applied?.topicId || '',
      status: authoritative?.status || applied?.terminalKind || '',
      terminalKind: authoritative?.terminalKind || applied?.terminalKind || '',
      stopIntent: Boolean(authoritative?.stopIntent || applied?.result?.stopIntentApplied),
      reply: authoritative?.reply || '',
      outboxPending: Boolean(authoritative?.outboxPending),
      applied: Boolean(applied),
      appliedAt: applied?.appliedAt || authoritative?.appliedAt || null,
      conflict,
      source: authoritative?.source || 'applied_settlements',
    }
  }

  // ---- #256 (OPT-5 Slice 2): Task Card Outbox Settlement (build / review / merge) ----

  function hasPendingTodoOutbox(todoId = '', sessionId = '') {
    if (!runtime || typeof runtime.listPendingOutbox !== 'function') return false
    const tdId = String(todoId || '').trim()
    const sid = String(sessionId || '').trim()
    const pending = runtime.listPendingOutbox({ ...(tdId ? { todoId: tdId } : {}), ...(sid ? { sessionId: sid } : {}) })
    for (const entry of pending) {
      if (!entry.todoId || entry.topicId) continue
      if (tdId && entry.todoId !== tdId) continue
      try {
        if (db.hasAppliedSettlement(entry.runId)) continue
      } catch {}
      return true
    }
    return false
  }

  function serializeTodoSettlement(todoId, fn) {
    return serializeSessionEvent(`todo:${String(todoId || '__global__')}`, fn)
  }

  function recordSupersededCardRun(run, todoId, extraResult = {}) {
    const rid = String(run?.runId || '').trim()
    if (!rid) return false
    const at = clock()
    try {
      db.recordAppliedSettlement({
        runId: rid,
        sessionId: String(run?.sessionId || ''),
        topicId: '',
        todoId: String(todoId || ''),
        terminalKind: 'stopped',
        result: { superseded: true, ...extraResult },
        appliedAt: at,
      })
      settledRuns.add(rid)
      if (settledRuns.size > 5000) settledRuns.delete(settledRuns.values().next().value)
      try { runtime?.markOutboxApplied?.(rid, at) } catch {}
      return true
    } catch {
      return false
    }
  }

  function inferTodoOutboxStage(entry) {
    const explicit = String(entry?.payload?.stage || '').trim()
    if (explicit === 'build' || explicit === 'review' || explicit === 'merge') return explicit
    const kind = String(entry?.terminalKind || '')
    if (kind === 'merge_completed' || kind === 'merge_failed' || kind === 'complete_completed') return 'merge'
    return 'build'
  }

  // Verify task-card outbox ownership strictly against kernel.sqlite runs.session_id/todo_id and current card bindings.
  function resolveTodoOutboxOwner(entry) {
    const stage = inferTodoOutboxStage(entry)
    const entryTodoId = String(entry?.todoId || '').trim()
    if (!entryTodoId) {
      return { conflict: true, reason: 'missing_todo_id', runId: entry.runId, sessionId: entry.sessionId || '', stage }
    }

    if (stage === 'merge') {
      const payloadTodoId = String(entry.payload?.todoId || '').trim()
      if (payloadTodoId && payloadTodoId !== entryTodoId) {
        return {
          conflict: true,
          reason: 'todo_id_mismatch',
          runId: entry.runId,
          sessionId: '',
          stage,
          candidateTodoIds: [entryTodoId, payloadTodoId],
        }
      }
      const todo = db.getTodo(entryTodoId)
      if (!todo) return { missing: true, todoId: entryTodoId, sessionId: '', stage }
      if (
        entry.terminalKind === 'merge_completed'
        && todo.mergeCommitSha
        && entry.payload?.mergeCommitSha
        && todo.mergeCommitSha !== entry.payload.mergeCommitSha
      ) {
        return {
          conflict: true,
          reason: 'merge_sha_mismatch',
          runId: entry.runId,
          sessionId: '',
          stage,
          candidateTodoIds: [todo.id],
        }
      }
      if (entry.terminalKind === 'merge_failed' && isTerminalPhase(todo.phase)) {
        return { superseded: true, reason: `todo_already_terminal:${todo.phase}`, owner: todo, sessionId: '', stage }
      }
      return { owner: todo, sessionId: '', stage }
    }

    const authRun = runtime?.getRun?.(entry.runId) || null
    if (authRun?.sessionId && entry.sessionId && authRun.sessionId !== entry.sessionId) {
      return {
        conflict: true,
        reason: 'session_id_mismatch',
        runId: entry.runId,
        sessionId: authRun.sessionId,
        outboxSessionId: entry.sessionId,
        stage,
        candidateTodoIds: [entryTodoId],
      }
    }
    if (authRun?.todoId && authRun.todoId !== entryTodoId) {
      return {
        conflict: true,
        reason: 'todo_id_mismatch',
        runId: entry.runId,
        sessionId: authRun.sessionId || entry.sessionId || '',
        stage,
        candidateTodoIds: [entryTodoId, authRun.todoId],
      }
    }
    const authSessionId = String(authRun?.sessionId || entry.sessionId || '').trim()
    const authTodoId = String(authRun?.todoId || entryTodoId).trim()
    const sessionOwners = authSessionId ? db.listTodosBySessionId(authSessionId) : []
    const foreignTodoOwners = sessionOwners.filter(t => t.id !== authTodoId)
    if (foreignTodoOwners.length > 0) {
      return {
        conflict: true,
        reason: 'cross_todo_session_mismatch',
        runId: entry.runId,
        sessionId: authSessionId,
        stage,
        candidateTodoIds: [...new Set([authTodoId, ...foreignTodoOwners.map(t => t.id)].filter(Boolean))],
      }
    }

    const todo = db.getTodo(authTodoId)
    if (!todo) return { missing: true, todoId: authTodoId, sessionId: authSessionId, stage }

    if (stage === 'review') {
      if (todo.reviewSessionId && authSessionId && todo.reviewSessionId !== authSessionId) {
        return { superseded: true, reason: 'review_session_replaced', owner: todo, sessionId: authSessionId, stage }
      }
      if (!todo.reviewSessionId && todo.phase === 'reviewing' && authSessionId) {
        return {
          conflict: true,
          reason: 'review_session_mismatch',
          runId: entry.runId,
          sessionId: authSessionId,
          stage,
          candidateTodoIds: [todo.id],
        }
      }
      if (todo.phase !== 'reviewing') {
        return { superseded: true, reason: `phase_changed:${todo.phase}`, owner: todo, sessionId: authSessionId, stage }
      }
      return { owner: todo, sessionId: authSessionId, stage }
    }

    // stage === 'build'
    if (todo.sessionId && authSessionId && todo.sessionId !== authSessionId) {
      return { superseded: true, reason: 'session_replaced', owner: todo, sessionId: authSessionId, stage }
    }
    if (!todo.sessionId && todo.phase === 'building' && authSessionId) {
      return {
        conflict: true,
        reason: 'build_session_mismatch',
        runId: entry.runId,
        sessionId: authSessionId,
        stage,
        candidateTodoIds: [todo.id],
      }
    }
    if (todo.phase !== 'building') {
      return { superseded: true, reason: `phase_changed:${todo.phase}`, owner: todo, sessionId: authSessionId, stage }
    }
    return { owner: todo, sessionId: authSessionId, stage }
  }

  // Apply one merge/completion outbox settlement atomically to infinite-code.sqlite with run_id idempotency.
  function consumeMergeSettlementSync({
    todoId,
    runId = '',
    outbox = null,
    inlinePayload = null,
    fromBoot = false,
  }) {
    const rid = String(runId || outbox?.runId || '').trim()
    let authOutbox = outbox || (rid ? runtime?.getOutboxEntry?.(rid) : null)
    // Outbox durability invariant: never consume a memory-buffered kernel commit into infinite-code.sqlite
    // until kernel.sqlite has actually committed settlement_outbox to disk.
    if (authOutbox?.buffered && rid) {
      try { runtime?.flushPendingCommits?.() } catch {}
      authOutbox = runtime?.getOutboxEntry?.(rid) || authOutbox
      if (authOutbox?.buffered) {
        if (rid) settledRuns.delete(rid)
        scheduleOutboxRetry()
        return { deferred: true, locked: true, terminalKind: authOutbox.terminalKind, error: 'kernel commit pending (database is locked)' }
      }
    }
    const payload = (authOutbox?.payload && typeof authOutbox.payload === 'object')
      ? authOutbox.payload
      : (inlinePayload && typeof inlinePayload === 'object' ? inlinePayload : {})
    const terminalKind = String(
      authOutbox?.terminalKind
      || (payload.outcome === 'failed' ? 'merge_failed' : (payload.nonGitComplete ? 'complete_completed' : 'merge_completed')),
    )
    const appliedAt = clock()
    const eventsToEmit = []
    let txResult
    try {
      txResult = db.withTransaction('todo_merge_settlement', () => {
        if (rid) {
          const existing = db.getAppliedSettlement(rid)
          if (existing) {
            return {
              alreadyApplied: true,
              existing,
              terminalKind: existing.terminalKind || terminalKind,
              todo: db.getTodo(todoId),
              appliedAt: existing.appliedAt,
            }
          }
        }
        const cur = db.getTodo(todoId)
        if (!cur) {
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: '', topicId: '', todoId: String(todoId || ''), terminalKind,
              result: { stage: 'merge', missing: true }, appliedAt,
            })
          }
          return { missing: true, terminalKind, appliedAt }
        }

        if (terminalKind === 'merge_completed') {
          const mergeSha = String(payload.mergeCommitSha || '')
          const baseBranch = String(payload.baseBranch || cur.baseBranch || 'main')
          const mergeResView = {
            ok: true,
            outcome: 'merged',
            baseBranch,
            branchName: String(payload.branchName || cur.branchName || ''),
            branchHead: String(payload.branchHead || ''),
            mergeCommitSha: mergeSha,
            worktreeRemoved: Boolean(payload.worktreeRemoved),
            branchDeleted: Boolean(payload.branchDeleted),
          }
          if (cur.phase === 'done' && mergeSha && cur.mergeCommitSha === mergeSha) {
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: '', topicId: cur.topicId || '', todoId: cur.id, terminalKind: 'merge_completed',
                result: { stage: 'merge', alreadyDone: true, mergeCommitSha: mergeSha }, appliedAt,
              })
            }
            return { alreadyApplied: true, terminalKind: 'merge_completed', todo: cur, merge: mergeResView, appliedAt }
          }
          const donePhase = cur.phase === 'done'
            ? 'done'
            : (canTransition(cur.phase, 'MERGE_COMPLETED')
                ? transitionPhase(cur.phase, 'MERGE_COMPLETED')
                : (canTransition(cur.phase, 'APPROVE_MERGE') ? transitionPhase(cur.phase, 'APPROVE_MERGE') : 'done'))
          const cleanupSuffix = payload.worktreeRemoved && payload.branchDeleted
            ? '（已自动清理工作树与分支）'
            : (payload.worktreeRemoved ? '（已自动清理工作树）' : '')
          const skillsLine = String(payload.skillsLine || '')
          const mergedSkills = Array.isArray(payload.mergedSkills) ? payload.mergedSkills : []
          const acceptanceResults = Array.isArray(payload.acceptanceResults) ? payload.acceptanceResults : []
          const caller = String(payload.caller || 'chief')
          const finished = db.finishTodoWithPendingJournal(cur.id, {
            phase: donePhase,
            mergeCommitSha: mergeSha,
            ...(payload.worktreeRemoved ? { worktreePath: '' } : {}),
            lastError: '',
            ...(acceptanceResults.length ? { acceptance: acceptanceResults } : {}),
            timeline: [
              ...(cur.timeline || []),
              { at: appliedAt, event: `已合入 ${baseBranch}（${mergeSha.slice(0, 8)}）${cleanupSuffix}` },
              ...(skillsLine ? [{ at: appliedAt, event: skillsLine }] : []),
            ],
          }, {
            eventKind: 'merged',
            summary: `合入 ${baseBranch} (${mergeSha.slice(0, 8)})`,
            actor: caller,
          })
          unlockDependentTodos(finished, eventsToEmit)
          settleSupersededCardsForTodo(finished.id, { kinds: ['delivery', 'plan', 'decision'], via: 'todo_merged', actor: caller, eventsToEmit })
          if (payload.autoMerged) {
            try {
              createAutoMergedSummaryCardSync(finished.id, { mergeRes: mergeResView, eventsToEmit })
            } catch (summaryErr) {
              if (isSqliteLockError(summaryErr)) throw summaryErr
              log?.warn?.('[core] auto-merged summary card skipped', { todoId: finished.id, error: String(summaryErr?.message || summaryErr) })
            }
          }
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid,
              sessionId: '',
              topicId: finished.topicId || '',
              todoId: finished.id,
              terminalKind: 'merge_completed',
              result: {
                stage: 'merge',
                phase: donePhase,
                mergeCommitSha: mergeSha,
                autoMerged: Boolean(payload.autoMerged),
              },
              appliedAt,
            })
          }
          eventsToEmit.push({ type: 'core.todo.merged', payload: { todo: finished, merge: mergeResView, mergedSkills } })
          return {
            applied: true,
            terminalKind: 'merge_completed',
            todo: finished,
            previousTodo: cur,
            merge: mergeResView,
            mergedSkills,
            skillsLine,
            callerSessionId: String(payload.callerSessionId || ''),
            appliedAt,
          }
        }

        if (terminalKind === 'complete_completed') {
          if (cur.phase === 'done') {
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: '', topicId: cur.topicId || '', todoId: cur.id, terminalKind: 'complete_completed',
                result: { stage: 'merge', alreadyDone: true }, appliedAt,
              })
            }
            return { alreadyApplied: true, terminalKind: 'complete_completed', todo: cur, appliedAt }
          }
          const donePhase = canTransition(cur.phase, 'APPROVE_MERGE')
            ? transitionPhase(cur.phase, 'APPROVE_MERGE')
            : (canTransition(cur.phase, 'COMPLETE') ? transitionPhase(cur.phase, 'COMPLETE') : 'done')
          const acceptanceResults = Array.isArray(payload.acceptanceResults) ? payload.acceptanceResults : []
          const caller = String(payload.caller || 'chief')
          const isWs = Boolean(payload.isWorkspaceProject)
          const finished = db.finishTodoWithPendingJournal(cur.id, {
            phase: donePhase,
            ...(acceptanceResults.length ? { acceptance: acceptanceResults } : {}),
            timeline: [
              ...(cur.timeline || []),
              { at: appliedAt, event: isWs ? '已完成并关闭验收（文件夹 workspace 项目：无 git 合入）' : '已完成并关闭验收' },
            ],
          }, {
            eventKind: 'completed',
            summary: isWs ? 'workspace 项目验收完成' : '非代码卡验收完成',
            actor: caller,
          })
          unlockDependentTodos(finished, eventsToEmit)
          settleSupersededCardsForTodo(finished.id, { kinds: ['delivery', 'plan', 'decision'], via: 'todo_completed', actor: caller, eventsToEmit })
          if (payload.autoMerged) {
            try {
              createAutoMergedSummaryCardSync(finished.id, { mergeRes: null, eventsToEmit })
            } catch (summaryErr) {
              if (isSqliteLockError(summaryErr)) throw summaryErr
              log?.warn?.('[core] auto-completed summary card skipped', { todoId: finished.id, error: String(summaryErr?.message || summaryErr) })
            }
          }
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid,
              sessionId: '',
              topicId: finished.topicId || '',
              todoId: finished.id,
              terminalKind: 'complete_completed',
              result: { stage: 'merge', phase: donePhase, autoMerged: Boolean(payload.autoMerged) },
              appliedAt,
            })
          }
          eventsToEmit.push({ type: 'core.todo.completed', payload: { todo: finished } })
          return {
            applied: true,
            terminalKind: 'complete_completed',
            todo: finished,
            previousTodo: cur,
            appliedAt,
          }
        }

        // terminalKind === 'merge_failed'
        if (isTerminalPhase(cur.phase)) {
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: '', topicId: cur.topicId || '', todoId: cur.id, terminalKind: 'merge_failed',
              result: { stage: 'merge', superseded: true, currentPhase: cur.phase }, appliedAt,
            })
          }
          return { superseded: true, terminalKind: 'merge_failed', todo: cur, appliedAt }
        }
        const errMsg = String(payload.error || '合入主分支失败')
        const errCode = String(payload.errorCode || '')
        const failedPhase = cur.phase === 'failed'
          ? 'failed'
          : (canTransition(cur.phase, 'MERGE_FAILED') ? transitionPhase(cur.phase, 'MERGE_FAILED') : 'failed')
        const failed = db.updateTodo(cur.id, {
          phase: failedPhase,
          lastError: errMsg,
          timeline: [...(cur.timeline || []), { at: appliedAt, event: `合入失败：${errMsg}` }],
        })
        if (rid) {
          db.recordAppliedSettlement({
            runId: rid,
            sessionId: '',
            topicId: cur.topicId || '',
            todoId: cur.id,
            terminalKind: 'merge_failed',
            result: { stage: 'merge', phase: failedPhase, errorCode: errCode },
            appliedAt,
          })
        }
        eventsToEmit.push({ type: 'core.todo.merge.failed', payload: { todo: failed, error: errMsg, errorCode: errCode || undefined } })
        return {
          applied: true,
          terminalKind: 'merge_failed',
          todo: failed,
          error: errMsg,
          baseDrift: payload.baseDrift || null,
          appliedAt,
        }
      })
    } catch (err) {
      if (isSqliteLockError(err)) {
        if (rid) settledRuns.delete(rid)
        log?.warn?.('[core] todo merge settlement deferred (database locked)', {
          todoId, runId: rid, terminalKind, error: String(err?.message || err),
        })
        scheduleOutboxRetry()
        return { deferred: true, locked: true, terminalKind, error: String(err?.message || err) }
      }
      throw err
    }

    if (rid) {
      outboxConflicts.delete(rid)
      outboxHeldByStop.delete(rid)
      settledRuns.add(rid)
      if (settledRuns.size > 5000) settledRuns.delete(settledRuns.values().next().value)
      try {
        runtime?.markOutboxApplied?.(rid, txResult.appliedAt || appliedAt)
      } catch (err) {
        log?.warn?.('[core] markOutboxApplied deferred (merge)', { runId: rid, error: String(err?.message || err) })
        scheduleOutboxRetry()
      }
    }

    if (txResult.applied && (terminalKind === 'merge_completed' || terminalKind === 'complete_completed')) {
      const targetTodo = txResult.todo
      let finalTodo = targetTodo
      try {
        if (syncWorkJournal(targetTodo.id, false)) {
          finalTodo = { ...db.appendTodoTimeline(targetTodo.id, '完工流水待同步，可使用 retry_merge 补写'), journalPending: true }
        }
      } catch (journalErr) {
        log?.warn?.('[core] post-merge syncWorkJournal deferred', { todoId: targetTodo.id, error: String(journalErr?.message || journalErr) })
      }
      txResult.todo = finalTodo
      try {
        hygieneService.scheduleCard(txResult.previousTodo || targetTodo, terminalKind === 'merge_completed' ? 'merged' : 'completed')
      } catch {}
    }

    if (!fromBoot) emitCollectedEvents(eventsToEmit)
    return txResult
  }

  // Apply one build terminal outbox settlement atomically to infinite-code.sqlite with run_id idempotency.
  // Async Git / test-gate work executes before the single infinite-code.sqlite transaction so a transient lock
  // rolls back cleanly without duplicating build_chat replies or losing the committed build output.
  async function consumeBuildSettlement({
    todoId,
    runId = '',
    sessionId = '',
    active = null,
    outbox = null,
    liveEvent = null,
    fromBoot = false,
  }) {
    const rid = String(runId || outbox?.runId || active?.runId || '').trim()
    let authOutbox = outbox || (rid ? runtime?.getOutboxEntry?.(rid) : null)
    if (authOutbox?.buffered && rid) {
      try { runtime?.flushPendingCommits?.() } catch {}
      authOutbox = runtime?.getOutboxEntry?.(rid) || authOutbox
      if (authOutbox?.buffered) {
        if (rid) settledRuns.delete(rid)
        scheduleOutboxRetry()
        return { deferred: true, locked: true, terminalKind: authOutbox.terminalKind, error: 'kernel commit pending (database is locked)' }
      }
    }
    const authRun = rid ? runtime?.getRun?.(rid) : null
    const payload = authOutbox?.payload && typeof authOutbox.payload === 'object' ? authOutbox.payload : {}
    const sid = String(authRun?.sessionId || sessionId || authOutbox?.sessionId || active?.sessionId || '')

    let terminalKind = String(authOutbox?.terminalKind || '')
    if (!terminalKind) {
      if (authRun?.status === 'completed' || liveEvent?.__terminalKind === 'completed') terminalKind = 'completed'
      else if (authRun?.status === 'stopped' || liveEvent?.__terminalKind === 'stopped') terminalKind = 'stopped'
      else if (authRun?.status === 'failed' || liveEvent?.__terminalKind === 'failed') terminalKind = 'failed'
    }
    if (authRun?.status === 'completed' || authOutbox?.terminalKind === 'completed') {
      terminalKind = 'completed'
    }
    if (!terminalKind) return { skipped: true }

    if (rid) {
      const already = db.getAppliedSettlement(rid)
      if (already) {
        try { runtime?.markOutboxApplied?.(rid, already.appliedAt) } catch {}
        settledRuns.add(rid)
        return { alreadyApplied: true, existing: already, terminalKind: already.terminalKind || terminalKind, appliedAt: already.appliedAt }
      }
    }

    const effectiveActive = {
      runId: rid,
      sessionId: sid,
      agentId: String(active?.agentId || payload.agentId || ''),
      configId: String(active?.configId || payload.configId || ''),
      triedConfigIds: Array.isArray(active?.triedConfigIds) && active.triedConfigIds.length
        ? active.triedConfigIds
        : (Array.isArray(payload.triedConfigIds) ? payload.triedConfigIds : []),
      withPlan: Boolean(active?.withPlan ?? payload.withPlan ?? false),
      instructions: String(active?.instructions || payload.instructions || ''),
      dispatchId: String(active?.dispatchId || payload.dispatchId || ''),
    }
    const isCurrentBuild = row => Boolean(
      row
      && row.phase === 'building'
      && !activeBuilds.has(todoId)
      && (!sid || row.sessionId === sid),
    )

    const stampApplied = appliedAt => {
      if (!rid) return
      outboxConflicts.delete(rid)
      outboxHeldByStop.delete(rid)
      settledRuns.add(rid)
      if (settledRuns.size > 5000) settledRuns.delete(settledRuns.values().next().value)
      pendingBuildGateCache.delete(rid)
      try {
        runtime?.markOutboxApplied?.(rid, appliedAt)
      } catch (err) {
        log?.warn?.('[core] markOutboxApplied deferred (build)', { runId: rid, error: String(err?.message || err) })
        scheduleOutboxRetry()
      }
    }

    const todo = db.getTodo(todoId)
    if (!todo) {
      if (rid) {
        try {
          const at = clock()
          db.recordAppliedSettlement({
            runId: rid, sessionId: sid, topicId: '', todoId: String(todoId || ''), terminalKind,
            result: { stage: 'build', missing: true }, appliedAt: at,
          })
          stampApplied(at)
        } catch (err) {
          if (isSqliteLockError(err)) { scheduleOutboxRetry(); return { deferred: true, locked: true, terminalKind, error: String(err?.message || err) } }
          throw err
        }
      }
      return { missing: true, terminalKind }
    }
    if (!isCurrentBuild(todo)) {
      if (rid) {
        try {
          const at = clock()
          db.recordAppliedSettlement({
            runId: rid, sessionId: sid, topicId: todo.topicId || '', todoId: todo.id, terminalKind,
            result: { stage: 'build', superseded: true, currentPhase: todo.phase }, appliedAt: at,
          })
          stampApplied(at)
        } catch (err) {
          if (isSqliteLockError(err)) { scheduleOutboxRetry(); return { deferred: true, locked: true, terminalKind, error: String(err?.message || err) } }
          throw err
        }
      }
      return { superseded: true, terminalKind }
    }
    const project = executionProject(todo, { create: false })
    const reportedModel = String(liveEvent?.model || payload.model || '')
    const reportedEffort = String(liveEvent?.effort || payload.effort || '')

    if (terminalKind === 'completed') {
      const reply = (authOutbox && typeof payload.reply === 'string') ? payload.reply : readLastAssistantReply(sid)
      const displayReply = materializeRunText(todo, reply)
      const toolCalls = (authOutbox && Number.isFinite(payload.toolCallsCount) && payload.toolCallsCount > 0)
        ? Number(payload.toolCallsCount)
        : readLastTurnToolCalls(sid)

      const buildModelStatePatch = row => {
        if (!reportedModel && !reportedEffort) return {}
        const prevMs = row?.modelState || {}
        return {
          modelState: {
            ...prevMs,
            ...(reportedModel && !prevMs.actualModelId ? { actualModelId: reportedModel } : {}),
            ...(reportedEffort && !prevMs.currentEffort ? { currentEffort: reportedEffort } : {}),
          },
        }
      }

      // 1A. Plan-mode completion (`withPlan` -> `confirm`)
      if (effectiveActive.withPlan && !todo.plan?.confirmedAt) {
        const appliedAt = clock()
        const eventsToEmit = []
        let txResult
        try {
          txResult = db.withTransaction('todo_build_settlement', () => {
            if (rid) {
              const existing = db.getAppliedSettlement(rid)
              if (existing) return { alreadyApplied: true, existing, appliedAt: existing.appliedAt }
            }
            const cur = db.getTodo(todoId)
            if (!isCurrentBuild(cur)) {
              if (rid) {
                db.recordAppliedSettlement({
                  runId: rid, sessionId: sid, topicId: cur?.topicId || '', todoId, terminalKind: 'completed',
                  result: { stage: 'build', superseded: true, currentPhase: cur?.phase || '' }, appliedAt,
                })
              }
              return { superseded: true, appliedAt }
            }
            releaseCooldownOnSuccess(effectiveActive.agentId, effectiveActive.configId, eventsToEmit)
            if (reply) db.appendTodoChat(todoId, { role: 'assistant', text: displayReply, runId: rid })
            const staleMid = discardStaleMidRunQueue(todoId, effectiveActive, rid, eventsToEmit)
            const confirmPhase = canTransition(cur.phase, 'PLAN_READY') ? transitionPhase(cur.phase, 'PLAN_READY') : 'confirm'
            const updated = db.updateTodo(todoId, {
              phase: confirmPhase,
              ...(cur.quotaFailCount ? { quotaFailCount: 0 } : {}),
              ...buildModelStatePatch(cur),
              plan: { text: reply, proposedAt: appliedAt },
              timeline: [
                ...(db.getTodo(todoId)?.timeline || []),
                { at: appliedAt, event: '方案已产出，等待确认' },
                ...(staleMid ? [{ at: appliedAt, event: staleMid.timelineEvent }] : []),
              ],
            })
            eventsToEmit.push({ type: 'core.todo.plan.ready', payload: { todo: updated } })
            try {
              syncTodoPlanCardSync(updated.id, { trigger: 'plan_ready', eventsToEmit })
            } catch (planCardErr) {
              if (isSqliteLockError(planCardErr)) throw planCardErr
              log?.warn?.('[core] syncTodoPlanCard skipped', { todoId: updated.id, error: String(planCardErr?.message || planCardErr) })
            }
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: updated.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'build', outcome: 'plan_ready', phase: confirmPhase }, appliedAt,
              })
            }
            return { applied: true, outcome: 'plan_ready', todo: updated, staleMid, appliedAt }
          })
        } catch (err) {
          if (isSqliteLockError(err)) {
            if (rid) settledRuns.delete(rid)
            log?.warn?.('[core] todo build settlement deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
            scheduleOutboxRetry()
            return { deferred: true, locked: true, terminalKind: 'completed', error: String(err?.message || err) }
          }
          throw err
        }
        stampApplied(txResult.appliedAt || appliedAt)
        if (!fromBoot) emitCollectedEvents(eventsToEmit)
        if (txResult.applied && !fromBoot) {
          await wakeManagingTopic(txResult.todo, 'plan_ready', txResult.staleMid ? `方案已就绪，请确认\n${txResult.staleMid.wakeNote}` : '方案已就绪，请确认')
        }
        return { ...txResult, terminalKind: 'completed' }
      }

      // 1B. Non-code deliverable cards (`question` / `content` / `research` / `deploy` / `ops`)
      if (isNoCodeKind(todo.kind)) {
        const judgment = judgeTextDeliverable({ text: reply, kind: todo.kind, toolCalls })
        const appliedAt = clock()
        const eventsToEmit = []
        let txResult
        try {
          txResult = db.withTransaction('todo_build_settlement', () => {
            if (rid) {
              const existing = db.getAppliedSettlement(rid)
              if (existing) return { alreadyApplied: true, existing, appliedAt: existing.appliedAt }
            }
            const cur = db.getTodo(todoId)
            if (!isCurrentBuild(cur)) {
              if (rid) {
                db.recordAppliedSettlement({
                  runId: rid, sessionId: sid, topicId: cur?.topicId || '', todoId, terminalKind: 'completed',
                  result: { stage: 'build', superseded: true, currentPhase: cur?.phase || '' }, appliedAt,
                })
              }
              return { superseded: true, appliedAt }
            }
            releaseCooldownOnSuccess(effectiveActive.agentId, effectiveActive.configId, eventsToEmit)
            if (reply) db.appendTodoChat(todoId, { role: 'assistant', text: displayReply, runId: rid })
            const owner = gateOwnerFor(cur, project)
            const clampedReply = clampText(deliverableBaseDir(cur, project)
              ? displayReply
              : materializeMarkdown(reply, cur?.projectId || project?.id || '', 'todo'), MAX_DELIVERABLE_TEXT_CHARS)

            if (!judgment.ok) {
              const parkPhase = cur.phase === 'building' ? transitionPhase(cur.phase, 'BUILD_COMPLETED') : cur.phase
              const rejected = db.updateTodo(todoId, {
                phase: parkPhase,
                ...(cur.quotaFailCount ? { quotaFailCount: 0 } : {}),
                ...buildModelStatePatch(cur),
                deliverable: {
                  delivered: false,
                  reason: judgment.reason,
                  hint: judgment.hint,
                  text: clampedReply,
                  toolCalls,
                  checkedAt: appliedAt,
                  gateOwner: owner,
                },
                timeline: [
                  ...(cur.timeline || []),
                  {
                    at: appliedAt,
                    event: `本轮回复（${reply.length} 字，工具调用 ${toolCalls} 次）未通过交付判定（${judgment.reason}）：${judgment.hint}，已转入待处理等待总管补充指令（不可直接收口）`,
                  },
                ],
              })
              if (rid) {
                db.recordAppliedSettlement({
                  runId: rid, sessionId: sid, topicId: rejected.topicId || '', todoId, terminalKind: 'completed',
                  result: { stage: 'build', outcome: 'deliverable_rejected', phase: parkPhase, reason: judgment.reason }, appliedAt,
                })
              }
              eventsToEmit.push({ type: 'core.todo.deliverable.rejected', payload: { todo: rejected, judgment } })
              return { applied: true, outcome: 'deliverable_rejected', todo: rejected, judgment, appliedAt }
            }

            const staleMid = discardStaleMidRunQueue(todoId, effectiveActive, rid, eventsToEmit)
            const reviewPhase = cur.phase === 'building' ? transitionPhase(cur.phase, 'BUILD_COMPLETED') : cur.phase
            const ready = db.updateTodo(todoId, {
              phase: reviewPhase,
              ...(cur.quotaFailCount ? { quotaFailCount: 0 } : {}),
              ...buildModelStatePatch(cur),
              deliverable: {
                delivered: true,
                reason: '',
                hint: '',
                text: clampedReply,
                toolCalls,
                deliveredAt: appliedAt,
                gateOwner: owner,
              },
              timeline: [
                ...(cur.timeline || []),
                {
                  at: appliedAt,
                  event: isDeployKind(cur.kind)
                    ? `部署报告已通过证据校验（${reply.length} 字，工具调用 ${toolCalls} 次），进入待验收（${owner === 'human' ? '需人工放行' : '可验收'}）`
                    : isOpsKind(cur.kind)
                      ? `运维报告已通过证据校验（${reply.length} 字，工具调用 ${toolCalls} 次），进入待验收（review）`
                      : `文本交付已通过充分性判定（${reply.length} 字，工具调用 ${toolCalls} 次），进入待验收（review）`,
                },
                ...(staleMid ? [{ at: appliedAt, event: staleMid.timelineEvent }] : []),
              ],
            })
            eventsToEmit.push({ type: 'core.todo.build.completed', payload: { todo: ready } })
            try {
              const readySnap = buildHostDeliverySnapshotSync(ready, { liveBinding: null, baseDrift: null })
              if (readySnap.deliveryState.deployPending || readySnap.deliveryState.uiConfirmPending) {
                syncTodoDeliveryCardWithSnapshot(ready, project, readySnap, {
                  trigger: readySnap.deliveryState.deployPending ? 'deploy_review_ready' : 'visual_review_ready',
                  liveBinding: null,
                  baseDrift: null,
                  eventsToEmit,
                })
              }
            } catch (dlvErr) {
              if (isSqliteLockError(dlvErr)) throw dlvErr
              log?.warn?.('[core] non-code delivery card sync skipped', { todoId: ready.id, error: String(dlvErr?.message || dlvErr) })
            }
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: ready.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'build', outcome: 'completed', phase: reviewPhase }, appliedAt,
              })
            }
            return { applied: true, outcome: 'completed', todo: ready, staleMid, appliedAt }
          })
        } catch (err) {
          if (isSqliteLockError(err)) {
            if (rid) settledRuns.delete(rid)
            log?.warn?.('[core] todo build settlement deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
            scheduleOutboxRetry()
            return { deferred: true, locked: true, terminalKind: 'completed', error: String(err?.message || err) }
          }
          throw err
        }
        if (txResult.outcome === 'deliverable_rejected') parkedRuns.delete(todoId)
        stampApplied(txResult.appliedAt || appliedAt)
        if (!fromBoot) emitCollectedEvents(eventsToEmit)
        if (txResult.applied && !fromBoot) {
          if (txResult.outcome === 'deliverable_rejected') {
            await wakeManagingTopic(txResult.todo, 'deliverable_insufficient', `${judgment.hint}（已停靠待处理，需补证据后再收口）`)
          } else {
            const baseWake = isDeployKind(txResult.todo.kind)
              ? '部署报告已就绪，请人工验收放行'
              : (isOpsKind(txResult.todo.kind) ? '运维报告已就绪，请验收' : '文本交付已就绪，请验收')
            await wakeManagingTopic(txResult.todo, 'build_completed', txResult.staleMid ? `${baseWake}\n${txResult.staleMid.wakeNote}` : baseWake)
          }
        }
        return { ...txResult, terminalKind: 'completed' }
      }

      // 1C. Workspace or Git worktree code build (async commit + diff + test gate BEFORE single atomic DB tx)
      let gateArtifact = null
      const cached = rid ? pendingBuildGateCache.get(rid) : null
      if (cached && cached.todoId === todoId) {
        if (cached.kind === 'code' && todo.worktreePath && existsSync(todo.worktreePath)) {
          const curBinding = await readReviewBinding(todo.worktreePath, { repoPath: project?.repoPath }).catch(() => null)
          if (curBinding?.clean && cached.headSha && curBinding.headSha === cached.headSha) {
            gateArtifact = cached
          } else {
            pendingBuildGateCache.delete(rid)
          }
        } else if (cached.kind === 'workspace' || cached.kind === 'plain') {
          gateArtifact = cached
        }
      }

      const recordSupersededBuild = curRow => {
        if (!rid) return
        try {
          const at = clock()
          db.recordAppliedSettlement({
            runId: rid, sessionId: sid, topicId: curRow?.topicId || '', todoId, terminalKind: 'completed',
            result: { stage: 'build', superseded: true, currentPhase: curRow?.phase || '' }, appliedAt: at,
          })
          stampApplied(at)
        } catch (supErr) {
          if (isSqliteLockError(supErr)) throw supErr
        }
      }

      try {
        if (!gateArtifact) {
          if (isCodeKind(todo.kind) && isWorkspaceProject(project)) {
            const snap = captureWorkspaceDelivery({ dataDir, todoId, dir: project.repoPath })
            const { gate, cancelled } = await runTrackedTestGate({
              todoId, todoNumber: todo.number,
              command: project.testCommand,
              cwd: project.repoPath,
              project,
              sessionId: sid,
              runId: rid,
            })
            if (disposed) return { skipped: true }
            const cur = db.getTodo(todoId)
            if (cancelled || !isCurrentBuild(cur)) {
              if (!cancelled) recordSupersededBuild(cur)
              return { cancelled: Boolean(cancelled), superseded: !cancelled }
            }
            gateArtifact = {
              todoId, kind: 'workspace', headSha: '',
              commitInfo: null, snap, gate, postGateDrift: null, readyLiveBinding: null,
            }
          } else if (isCodeKind(todo.kind) && todo.worktreePath && project) {
            let commitInfo = { committed: false, headSha: '' }
            try {
              commitInfo = await commitWorktreeChanges(todo.worktreePath, `feat(#${todo.number}): ${todo.title}`, {
                repoPath: project.repoPath,
              })
            } catch (err) {
              log?.warn?.('[core] auto-commit worktree failed', { todoId, error: String(err?.message || err) })
            }
            if (disposed) return { skipped: true }
            const afterCommitTodo = db.getTodo(todoId)
            if (!isCurrentBuild(afterCommitTodo)) {
              recordSupersededBuild(afterCommitTodo)
              return { superseded: true }
            }
            const snap = await captureWorktreeSnapshot({
              repoPath: project.repoPath,
              worktreePath: todo.worktreePath,
              baseBranch: todo.baseBranch || project.defaultBranch || 'main',
              baseSha: todo.baseSha,
            })
            if (disposed) return { skipped: true }
            const afterSnapTodo = db.getTodo(todoId)
            if (!isCurrentBuild(afterSnapTodo)) {
              recordSupersededBuild(afterSnapTodo)
              return { superseded: true }
            }
            ensureWorktreeDeps(todo, project)
            const { gate, cancelled } = await runTrackedTestGate({
              todoId, todoNumber: todo.number,
              command: project.testCommand,
              cwd: todo.worktreePath,
              bindGitHead: true,
              project,
              sessionId: sid,
              runId: rid,
              baseDrift: snap.baseDrift,
            })
            if (disposed) return { skipped: true }
            const cur = db.getTodo(todoId)
            if (cancelled || !isCurrentBuild(cur)) {
              if (!cancelled) recordSupersededBuild(cur)
              return { cancelled: Boolean(cancelled), superseded: !cancelled }
            }
            const postGateDrift = await readTodoBaseDrift(cur, project) || (snap.baseDrift?.available ? snap.baseDrift : null)
            if (disposed) return { skipped: true }
            const afterDriftTodo = db.getTodo(todoId)
            if (!isCurrentBuild(afterDriftTodo)) {
              recordSupersededBuild(afterDriftTodo)
              return { superseded: true }
            }
            let readyLiveBinding = existsSync(cur.worktreePath)
              ? await readReviewBinding(cur.worktreePath, { repoPath: project?.repoPath }).catch(() => null)
              : null
            if (disposed) return { skipped: true }
            if (readyLiveBinding) {
              readyLiveBinding = await attachUiChangeSinceConfirm(cur, project, readyLiveBinding)
              if (disposed) return { skipped: true }
            }
            gateArtifact = {
              todoId,
              kind: 'code',
              headSha: String(gate?.headSha || commitInfo.headSha || readyLiveBinding?.headSha || ''),
              commitInfo,
              snap,
              gate,
              postGateDrift,
              readyLiveBinding,
            }
          } else {
            gateArtifact = {
              todoId, kind: 'plain', headSha: '',
              commitInfo: null, snap: null, gate: null, postGateDrift: null, readyLiveBinding: null,
            }
          }
          if (rid && gateArtifact) {
            pendingBuildGateCache.set(rid, gateArtifact)
            if (pendingBuildGateCache.size > 100) pendingBuildGateCache.delete(pendingBuildGateCache.keys().next().value)
          }
        }
      } catch (err) {
        if (isSqliteLockError(err)) {
          if (rid) settledRuns.delete(rid)
          log?.warn?.('[core] todo build gate prep deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
          scheduleOutboxRetry()
          return { deferred: true, locked: true, terminalKind: 'completed', error: String(err?.message || err) }
        }
        throw err
      }

      const appliedAt = clock()
      const eventsToEmit = []
      let txResult
      try {
        txResult = db.withTransaction('todo_build_settlement', () => {
          if (rid) {
            const existing = db.getAppliedSettlement(rid)
            if (existing) return { alreadyApplied: true, existing, appliedAt: existing.appliedAt }
          }
          const cur = db.getTodo(todoId)
          if (!isCurrentBuild(cur)) {
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: cur?.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'build', superseded: true, currentPhase: cur?.phase || '' }, appliedAt,
              })
            }
            return { superseded: true, appliedAt }
          }
          releaseCooldownOnSuccess(effectiveActive.agentId, effectiveActive.configId, eventsToEmit)
          if (reply) db.appendTodoChat(todoId, { role: 'assistant', text: displayReply, runId: rid })

          if (gateArtifact.kind === 'workspace') {
            const { snap, gate } = gateArtifact
            const evidenceLine = describeWorkspaceDelivery(snap.diffStat)
            if (gate.executed && gate.exitCode !== 0) {
              const failedPhase = canTransition(cur.phase, 'BUILD_FAILED') ? transitionPhase(cur.phase, 'BUILD_FAILED') : 'failed'
              const failedTodo = db.updateTodo(todoId, {
                phase: failedPhase,
                ...(cur.quotaFailCount ? { quotaFailCount: 0 } : {}),
                ...buildModelStatePatch(cur),
                diffs: snap.diffs,
                diffStat: snap.diffStat,
                testGate: gate,
                lastError: gate.summary,
                failedCount: Number(cur.failedCount || 0) + 1,
                timeline: [...(cur.timeline || []), { at: appliedAt, event: evidenceLine }, { at: appliedAt, event: `测试门禁失败：${gate.summary}` }],
              })
              if (rid) {
                db.recordAppliedSettlement({
                  runId: rid, sessionId: sid, topicId: failedTodo.topicId || '', todoId, terminalKind: 'completed',
                  result: { stage: 'build', outcome: 'gate_failed', phase: failedPhase, exitCode: gate.exitCode }, appliedAt,
                })
              }
              eventsToEmit.push({ type: 'core.todo.gate.failed', payload: { todo: failedTodo, testGate: gate } })
              return { applied: true, outcome: 'gate_failed', todo: failedTodo, gate, baseDrift: null, appliedAt }
            }
            const staleMid = discardStaleMidRunQueue(todoId, effectiveActive, rid, eventsToEmit)
            const reviewPhase = transitionPhase(cur.phase, 'BUILD_COMPLETED')
            const ready = db.updateTodo(todoId, {
              phase: reviewPhase,
              ...(cur.quotaFailCount ? { quotaFailCount: 0 } : {}),
              ...buildModelStatePatch(cur),
              diffs: snap.diffs,
              diffStat: snap.diffStat,
              testGate: gate,
              timeline: [
                ...(cur.timeline || []),
                { at: appliedAt, event: evidenceLine },
                { at: appliedAt, event: gate.executed ? `测试门禁通过：${gate.summary}` : '未配置门禁（文件夹 workspace 项目：不建分支、不跑合并门禁）' },
                { at: appliedAt, event: '构建完成，进入待验收（review）' },
                ...(staleMid ? [{ at: appliedAt, event: staleMid.timelineEvent }] : []),
              ],
            })
            eventsToEmit.push({ type: 'core.todo.build.completed', payload: { todo: ready } })
            try {
              const readySnap = buildHostDeliverySnapshotSync(ready, { liveBinding: null, baseDrift: null })
              if (readySnap.deliveryState.deployPending || readySnap.deliveryState.uiConfirmPending) {
                syncTodoDeliveryCardWithSnapshot(ready, project, readySnap, {
                  trigger: readySnap.deliveryState.deployPending ? 'build_completed_deploy_redline' : 'build_completed_ui_confirm',
                  liveBinding: null,
                  baseDrift: null,
                  eventsToEmit,
                })
              }
            } catch (dlvErr) {
              if (isSqliteLockError(dlvErr)) throw dlvErr
              log?.warn?.('[core] build_completed delivery card sync skipped', { todoId: ready.id, error: String(dlvErr?.message || dlvErr) })
            }
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: ready.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'build', outcome: 'completed', phase: reviewPhase }, appliedAt,
              })
            }
            return { applied: true, outcome: 'completed', todo: ready, staleMid, hasRepoCode: false, uiConfirmAutoCard: false, baseDrift: null, appliedAt }
          }

          if (gateArtifact.kind === 'code') {
            const { commitInfo, snap, gate, postGateDrift, readyLiveBinding } = gateArtifact
            const effectiveDiffStat = mergeDiffStatWithDrift(snap.diffStat, postGateDrift)
            const deliveryDriftNote = postGateDrift?.notice && (!gate.executed || postGateDrift.notice !== snap.baseDrift?.notice)
              ? [{ at: appliedAt, event: postGateDrift.notice }]
              : []
            const zeroChangeNote = (!commitInfo.committed && snap.diffs.length === 0)
              ? [{ at: appliedAt, event: '注意：本轮构建未检测到任何代码文件改动（0 files changed）' }]
              : []
            if (gate.exitCode !== 0) {
              const failedPhase = canTransition(cur.phase, 'BUILD_FAILED') ? transitionPhase(cur.phase, 'BUILD_FAILED') : 'failed'
              const failedTodo = db.updateTodo(todoId, {
                phase: failedPhase,
                ...(cur.quotaFailCount ? { quotaFailCount: 0 } : {}),
                ...buildModelStatePatch(cur),
                diffs: snap.diffs,
                diffStat: effectiveDiffStat,
                testGate: gate,
                lastError: gate.summary,
                failedCount: Number(cur.failedCount || 0) + 1,
                timeline: [...(cur.timeline || []), ...zeroChangeNote, ...deliveryDriftNote, { at: appliedAt, event: `测试门禁失败：${gate.summary}` }],
              })
              if (rid) {
                db.recordAppliedSettlement({
                  runId: rid, sessionId: sid, topicId: failedTodo.topicId || '', todoId, terminalKind: 'completed',
                  result: { stage: 'build', outcome: 'gate_failed', phase: failedPhase, exitCode: gate.exitCode, headSha: gate.headSha || '' }, appliedAt,
                })
              }
              eventsToEmit.push({
                type: 'core.todo.gate.failed',
                payload: { todo: failedTodo, testGate: gate, ...(postGateDrift ? { baseDrift: postGateDrift } : {}) },
              })
              return { applied: true, outcome: 'gate_failed', todo: failedTodo, gate, baseDrift: postGateDrift, appliedAt }
            }

            const staleMid = discardStaleMidRunQueue(todoId, effectiveActive, rid, eventsToEmit)
            const reviewPhase = transitionPhase(cur.phase, 'BUILD_COMPLETED')
            const ready = db.updateTodo(todoId, {
              phase: reviewPhase,
              ...(cur.quotaFailCount ? { quotaFailCount: 0 } : {}),
              ...buildModelStatePatch(cur),
              diffs: snap.diffs,
              diffStat: effectiveDiffStat,
              testGate: gate,
              timeline: [
                ...(cur.timeline || []),
                ...(commitInfo.committed ? [{ at: appliedAt, event: `工作树已自动提交（${commitInfo.headSha.slice(0, 8)}）` }] : []),
                ...zeroChangeNote,
                ...deliveryDriftNote,
                { at: appliedAt, event: gate.executed ? `测试门禁通过：${gate.summary}` : '构建完成（未配置测试门禁）' },
                { at: appliedAt, event: '构建与门禁完成，进入待处理（待总管派发独立审查）' },
                ...(staleMid ? [{ at: appliedAt, event: staleMid.timelineEvent }] : []),
              ],
            })
            eventsToEmit.push({
              type: 'core.todo.build.completed',
              payload: { todo: ready, ...(postGateDrift ? { baseDrift: postGateDrift } : {}) },
            })
            let uiConfirmAutoCard = false
            try {
              const readySnap = buildHostDeliverySnapshotSync(ready, { liveBinding: readyLiveBinding, baseDrift: postGateDrift })
              if (readySnap.deliveryState.deployPending || readySnap.deliveryState.uiConfirmPending) {
                const synced = syncTodoDeliveryCardWithSnapshot(ready, project, readySnap, {
                  trigger: readySnap.deliveryState.deployPending ? 'build_completed_deploy_redline' : 'build_completed_ui_confirm',
                  liveBinding: readyLiveBinding,
                  baseDrift: postGateDrift,
                  eventsToEmit,
                })
                uiConfirmAutoCard = Boolean(synced?.card && readySnap.deliveryState.uiConfirmPending)
              }
            } catch (dlvErr) {
              if (isSqliteLockError(dlvErr)) throw dlvErr
              log?.warn?.('[core] build_completed delivery card sync skipped', { todoId: ready.id, error: String(dlvErr?.message || dlvErr) })
            }
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: ready.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'build', outcome: 'completed', phase: reviewPhase, headSha: gateArtifact.headSha || '' }, appliedAt,
              })
            }
            return { applied: true, outcome: 'completed', todo: ready, staleMid, hasRepoCode: true, uiConfirmAutoCard, baseDrift: postGateDrift, appliedAt }
          }

          // Plain build completion (code kind without repo/worktree)
          const staleMid = discardStaleMidRunQueue(todoId, effectiveActive, rid, eventsToEmit)
          const reviewPhase = transitionPhase(cur.phase, 'BUILD_COMPLETED')
          const ready = db.updateTodo(todoId, {
            phase: reviewPhase,
            ...(cur.quotaFailCount ? { quotaFailCount: 0 } : {}),
            ...buildModelStatePatch(cur),
            timeline: [
              ...(cur.timeline || []),
              { at: appliedAt, event: '构建完成，进入待验收（review）' },
              ...(staleMid ? [{ at: appliedAt, event: staleMid.timelineEvent }] : []),
            ],
          })
          eventsToEmit.push({ type: 'core.todo.build.completed', payload: { todo: ready } })
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: ready.topicId || '', todoId, terminalKind: 'completed',
              result: { stage: 'build', outcome: 'completed', phase: reviewPhase }, appliedAt,
            })
          }
          return { applied: true, outcome: 'completed', todo: ready, staleMid, hasRepoCode: false, uiConfirmAutoCard: false, baseDrift: null, appliedAt }
        })
      } catch (err) {
        if (isSqliteLockError(err)) {
          if (rid) settledRuns.delete(rid)
          log?.warn?.('[core] todo build settlement deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
          scheduleOutboxRetry()
          return { deferred: true, locked: true, terminalKind: 'completed', error: String(err?.message || err) }
        }
        throw err
      }

      stampApplied(txResult.appliedAt || appliedAt)
      if (!fromBoot) emitCollectedEvents(eventsToEmit)
      if (txResult.applied && !fromBoot) {
        if (txResult.outcome === 'gate_failed') {
          await wakeManagingTopic(txResult.todo, 'gate_failed', txResult.gate.summary, txResult.baseDrift ? { baseDrift: txResult.baseDrift } : undefined)
        } else {
          const baseWake = txResult.hasRepoCode
            ? (txResult.uiConfirmAutoCard
                ? '构建与测试门禁已完成，该项目已开启 UI 人工确认且检测到 UI 源码改动，已生成待拍板交付卡，待用户确认后再送独立审查'
                : '构建与测试门禁已完成，已停靠待处理，请核验变更并调用 run_review 派发独立审查')
            : '构建完成，请验收'
          await wakeManagingTopic(
            txResult.todo,
            'build_completed',
            txResult.staleMid ? `${baseWake}\n${txResult.staleMid.wakeNote}` : baseWake,
            txResult.baseDrift ? { baseDrift: txResult.baseDrift } : undefined,
          )
        }
      }
      return { ...txResult, terminalKind: 'completed' }
    }

    const userAborted = terminalKind === 'stopped'
      || Boolean(payload.userAborted)
      || (terminalKind === 'failed' && isUserAbortedFailure(liveEvent || payload.failure || {}, liveEvent?.error || payload.error || authRun?.error || ''))

    if (terminalKind === 'failed' && !userAborted) {
      const rawErrText = String(liveEvent?.error || payload.error || authRun?.error || '构建会话异常结束')
      const tailExcerpt = extractProviderErrorExcerpt(liveEvent?.turn_tail)
      const errText = (tailExcerpt && !rawErrText.includes(tailExcerpt.slice(0, 40)) && /^(?:Internal error|ACP process exited|HARNESS_STREAM_ERROR)/i.test(rawErrText.trim()))
        ? clampText(`${rawErrText} — ${tailExcerpt}`, 2000)
        : rawErrText
      const builder = effectiveActive.agentId ? db.getAgent(effectiveActive.agentId) : null
      const stopReason = String(liveEvent?.stop_reason || payload.stopReason || payload.failure?.stopReason || '')
      const abnormalStop = acpStopFailure(stopReason)
      let failure = abnormalStop || payload.diagnosedFailure || null
      if (!failure) {
        const diagInput = liveEvent || (payload.failure ? { error_code: payload.failure.code, remedy: payload.failure.remedy, matched_rule_id: payload.failure.matchedRuleId, stop_reason: stopReason } : {})
        failure = (await diagnoseRunFailure(diagInput, errText, builder, { todoId })).failure
        if (rid) runtime?.updateRunSettlementMeta?.(rid, { diagnosing: false, diagnosedFailure: failure })
      }
      if (disposed || shuttingDown) return { skipped: true }
      const curAfterDiag = db.getTodo(todoId)
      if (!isCurrentBuild(curAfterDiag)) {
        if (rid) {
          const at = clock()
          try {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: curAfterDiag?.topicId || '', todoId, terminalKind: 'failed',
              result: { stage: 'build', superseded: true, currentPhase: curAfterDiag?.phase || '' }, appliedAt: at,
            })
            stampApplied(at)
          } catch (err) {
            if (isSqliteLockError(err)) { scheduleOutboxRetry(); return { deferred: true, locked: true, terminalKind: 'failed', error: String(err?.message || err) } }
            throw err
          }
        }
        return { superseded: true, terminalKind: 'failed' }
      }

      const cls = resolveEffectiveModelFailure(errText, failure)
      const quotaKind = quotaFailureKind(failure, cls)
      const quotaLimit = db.getSettings().quotaFailLimit
      const wouldReachQuotaLimit = Boolean(quotaKind && (Number(curAfterDiag.quotaFailCount || 0) + 1 >= quotaLimit))

      // Automatic failover to next fallback config (live only; atomic prep transaction so lock rolls back cleanly).
      if (!fromBoot && !abnormalStop && cls.switchable && builder?.autoFallback && !wouldReachQuotaLimit) {
        const tried = mergeTriedConfigIds(effectiveActive.triedConfigIds, effectiveActive.configId)
        let fallback = null
        let failoverAt = 0
        const prepEvents = []
        try {
          db.withTransaction('build_failover_prep', () => {
            if (rid && db.getAppliedSettlement(rid)) return
            const cur = db.getTodo(todoId)
            if (!isCurrentBuild(cur)) return
            const cooldownsBefore = db.listCooldownsForAgent(builder.id)
            const candidate = selectNextFallbackConfig({
              agent: builder,
              failedConfigId: effectiveActive.configId,
              cooldowns: cooldownsBefore,
              excludeConfigIds: tried,
            })
            if (!candidate) return
            failoverAt = clock()
            countQuotaFailure(todoId, quotaKind, errText, prepEvents)
            db.recordConfigCooldown({
              agentId: builder.id,
              configId: effectiveActive.configId,
              category: quotaKind === 'quota' ? QUOTA_COOLDOWN_CATEGORY : cls.category,
              reason: errText,
            })
            db.appendTodoTimeline(todoId, `构建故障（${cls.label}），自动切换至 ${formatConfigLabel(candidate.config, candidate.index)} 重跑`)
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: cur.topicId || '', todoId, terminalKind: 'failed',
                result: { stage: 'build', failover: true, fallbackConfigId: candidate.config.id }, appliedAt: failoverAt,
              })
            }
            fallback = candidate
          })
        } catch (err) {
          if (isSqliteLockError(err)) {
            if (rid) settledRuns.delete(rid)
            log?.warn?.('[core] build failover prep deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
            scheduleOutboxRetry()
            return { deferred: true, locked: true, terminalKind: 'failed', error: String(err?.message || err) }
          }
          throw err
        }
        if (fallback) {
          stampApplied(failoverAt || clock())
          emitCollectedEvents(prepEvents)
          await startBuild({
            todoId,
            agentId: builder.id,
            configId: fallback.config.id,
            explicitConfig: true,
            triedConfigIds: tried,
            withPlan: effectiveActive.withPlan,
            retryOf: effectiveActive,
            fresh: true,
            auto: true,
          })
          return { applied: true, failover: true, terminalKind: 'failed' }
        }
      }

      const failDrift = await readTodoBaseDrift(curAfterDiag, project)
      const appliedAt = clock()
      const eventsToEmit = []
      let txResult
      try {
        txResult = db.withTransaction('todo_build_settlement', () => {
          if (rid) {
            const existing = db.getAppliedSettlement(rid)
            if (existing) return { alreadyApplied: true, existing, appliedAt: existing.appliedAt }
          }
          const cur = db.getTodo(todoId)
          if (!isCurrentBuild(cur)) {
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: cur?.topicId || '', todoId, terminalKind: 'failed',
                result: { stage: 'build', superseded: true, currentPhase: cur?.phase || '' }, appliedAt,
              })
            }
            return { superseded: true, appliedAt }
          }
          const quotaGuard = countQuotaFailure(todoId, quotaKind, errText, eventsToEmit)
          if (quotaKind === 'quota' && builder && effectiveActive.configId) {
            db.recordConfigCooldown({ agentId: builder.id, configId: effectiveActive.configId, category: QUOTA_COOLDOWN_CATEGORY, reason: errText })
          }
          const storedError = clampText(errText, MAX_LAST_ERROR_CHARS)
          if (!abnormalStop && quotaKind === 'quota' && builder && !quotaGuard.reached) {
            const pause = syncQuotaPause(builder, appliedAt, eventsToEmit)
            if (pause) {
              const curQ = db.getTodo(todoId)
              if (project?.systemKey === 'adhoc') assertAdhocAgentUnchanged(curQ, requireAdhocAgent(builder.id).id)
              db.updateTodo(todoId, {
                phase: 'queued',
                lastError: storedError,
                failedCount: Number(curQ.failedCount || 0) + 1,
                timeline: [
                  ...(curQ.timeline || []),
                  {
                    at: appliedAt,
                    event: `构建失败：${errText}${failure.remedy ? `（建议处置：${failure.remedy}）` : ''}`,
                    kind: 'run.failed',
                    error: storedError,
                    errorCode: failure.code,
                    remedy: failure.remedy,
                    matchedRuleId: failure.matchedRuleId,
                  },
                ],
              })
              const instructions = retryInstructions(effectiveActive, db.getTodoQueueItem(todoId))
              db.enqueueTodoBuild({ todoId, projectId: curQ.projectId, withPlan: effectiveActive.withPlan, fresh: false })
              if (instructions) db.appendTodoQueueStartNote(todoId, instructions)
              notePausedOnCard(todoId, pause, builder)
              const queuedTodo = db.getTodo(todoId)
              if (rid) {
                db.recordAppliedSettlement({
                  runId: rid, sessionId: sid, topicId: queuedTodo?.topicId || '', todoId, terminalKind: 'failed',
                  result: { stage: 'build', outcome: 'quota_requeued', phase: 'queued', errorCode: failure.code }, appliedAt,
                })
              }
              eventsToEmit.push({ type: 'core.todo.queued', payload: { todo: queuedTodo, quotaPaused: true } })
              return { applied: true, outcome: 'quota_requeued', todo: queuedTodo, appliedAt }
            }
          }

          const freshCur = db.getTodo(todoId)
          const failedPhase = canTransition(freshCur.phase, 'BUILD_FAILED') ? transitionPhase(freshCur.phase, 'BUILD_FAILED') : 'failed'
          const timelineEntry = {
            at: appliedAt,
            event: `构建失败：${errText}${failure.remedy ? `（建议处置：${failure.remedy}）` : ''}`,
            kind: 'run.failed',
            error: storedError,
            errorCode: failure.code,
            remedy: failure.remedy,
            matchedRuleId: failure.matchedRuleId,
          }
          if (abnormalStop) {
            holdBuildForRetry(freshCur, effectiveActive)
            timelineEntry.event += '。已保留原任务要求，等待明确重试'
          }
          const failed = db.updateTodo(todoId, {
            phase: failedPhase,
            lastError: storedError,
            failedCount: Number(freshCur.failedCount || 0) + 1,
            timeline: [...(freshCur.timeline || []), timelineEntry],
          })
          recordTodoJournal(failed, {
            eventKind: 'failed',
            finalStatus: 'failed',
            summary: errText,
            actor: effectiveActive.agentId || 'builder',
            idempotencyKey: `${failed.id}:build_failed:${rid || failed.updatedAt}`,
          })
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: failed.topicId || '', todoId, terminalKind: 'failed',
              result: { stage: 'build', outcome: 'failed', phase: failedPhase, errorCode: failure.code }, appliedAt,
            })
          }
          eventsToEmit.push({
            type: 'core.todo.build.failed',
            payload: {
              todo: failed,
              error: errText,
              errorCode: failure.code,
              remedy: failure.remedy,
              matchedRuleId: failure.matchedRuleId,
            },
          })
          return { applied: true, outcome: 'failed', todo: failed, appliedAt }
        })
      } catch (err) {
        if (isSqliteLockError(err)) {
          if (rid) settledRuns.delete(rid)
          log?.warn?.('[core] todo build failure settlement deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
          scheduleOutboxRetry()
          return { deferred: true, locked: true, terminalKind: 'failed', error: String(err?.message || err) }
        }
        throw err
      }

      stampApplied(txResult.appliedAt || appliedAt)
      if (!fromBoot) emitCollectedEvents(eventsToEmit)
      if (txResult.applied && txResult.outcome === 'failed' && !fromBoot) {
        await wakeManagingTopic(txResult.todo, 'build_failed', failure.remedy ? `${errText}\n建议处置：${failure.remedy}` : errText, { baseDrift: failDrift })
      }
      return { ...txResult, terminalKind: 'failed' }
    }

    // Stopped (including user-aborted run.failed arriving outside cancelBuild)
    const appliedAt = clock()
    const eventsToEmit = []
    let txResult
    try {
      txResult = db.withTransaction('todo_build_settlement', () => {
        if (rid) {
          const existing = db.getAppliedSettlement(rid)
          if (existing) return { alreadyApplied: true, existing, appliedAt: existing.appliedAt }
        }
        const curStopped = db.getTodo(todoId)
        if (!curStopped || curStopped.phase !== 'building' || (sid && curStopped.sessionId !== sid)) {
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: curStopped?.topicId || '', todoId, terminalKind: 'stopped',
              result: { stage: 'build', superseded: true, currentPhase: curStopped?.phase || '' }, appliedAt,
            })
          }
          return { superseded: true, appliedAt }
        }
        const nextPhase = canTransition(curStopped.phase, 'CANCEL') ? transitionPhase(curStopped.phase, 'CANCEL') : 'todo'
        const stopped = db.updateTodo(todoId, {
          phase: nextPhase,
          timeline: [...(curStopped.timeline || []), { at: appliedAt, event: '构建运行已中止，退回待开始' }],
        })
        if (rid) {
          db.recordAppliedSettlement({
            runId: rid, sessionId: sid, topicId: stopped.topicId || '', todoId, terminalKind: 'stopped',
            result: { stage: 'build', outcome: 'stopped', phase: nextPhase }, appliedAt,
          })
        }
        eventsToEmit.push({ type: 'core.todo.build.stopped', payload: { todo: stopped, sessionId: sid, runId: rid } })
        return { applied: true, outcome: 'stopped', todo: stopped, appliedAt }
      })
    } catch (err) {
      if (isSqliteLockError(err)) {
        if (rid) settledRuns.delete(rid)
        log?.warn?.('[core] todo build stop settlement deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
        scheduleOutboxRetry()
        return { deferred: true, locked: true, terminalKind: 'stopped', error: String(err?.message || err) }
      }
      throw err
    }

    stampApplied(txResult.appliedAt || appliedAt)
    if (!fromBoot) emitCollectedEvents(eventsToEmit)
    return { ...txResult, terminalKind: 'stopped' }
  }

  // Apply one independent review terminal outbox settlement atomically to infinite-code.sqlite with run_id idempotency.
  // Preserves reviewSha binding, stale-worktree rejection, reworkCount ceiling, and enqueueRepoAutoMerge serialization.
  async function consumeReviewSettlement({
    todoId,
    runId = '',
    sessionId = '',
    active = null,
    outbox = null,
    liveEvent = null,
    fromBoot = false,
  }) {
    const rid = String(runId || outbox?.runId || active?.runId || '').trim()
    let authOutbox = outbox || (rid ? runtime?.getOutboxEntry?.(rid) : null)
    if (authOutbox?.buffered && rid) {
      try { runtime?.flushPendingCommits?.() } catch {}
      authOutbox = runtime?.getOutboxEntry?.(rid) || authOutbox
      if (authOutbox?.buffered) {
        if (rid) settledRuns.delete(rid)
        scheduleOutboxRetry()
        return { deferred: true, locked: true, terminalKind: authOutbox.terminalKind, error: 'kernel commit pending (database is locked)' }
      }
    }
    const authRun = rid ? runtime?.getRun?.(rid) : null
    const payload = authOutbox?.payload && typeof authOutbox.payload === 'object' ? authOutbox.payload : {}
    const sid = String(authRun?.sessionId || sessionId || authOutbox?.sessionId || active?.sessionId || '')

    let terminalKind = String(authOutbox?.terminalKind || '')
    if (!terminalKind) {
      if (authRun?.status === 'completed' || liveEvent?.__terminalKind === 'completed') terminalKind = 'completed'
      else if (authRun?.status === 'stopped' || liveEvent?.__terminalKind === 'stopped') terminalKind = 'stopped'
      else if (authRun?.status === 'failed' || liveEvent?.__terminalKind === 'failed') terminalKind = 'failed'
    }
    if (authRun?.status === 'completed' || authOutbox?.terminalKind === 'completed') {
      terminalKind = 'completed'
    }
    if (!terminalKind) return { skipped: true }

    if (rid) {
      const already = db.getAppliedSettlement(rid)
      if (already) {
        pendingReviewNudges.delete(rid)
        try { runtime?.markOutboxApplied?.(rid, already.appliedAt) } catch {}
        settledRuns.add(rid)
        return { alreadyApplied: true, existing: already, terminalKind: already.terminalKind || terminalKind, appliedAt: already.appliedAt }
      }
    }

    const effectiveActive = {
      runId: rid,
      sessionId: sid,
      agentId: String(active?.agentId || payload.agentId || ''),
      configId: String(active?.configId || payload.configId || ''),
      triedConfigIds: Array.isArray(active?.triedConfigIds) && active.triedConfigIds.length
        ? active.triedConfigIds
        : (Array.isArray(payload.triedConfigIds) ? payload.triedConfigIds : []),
      targetHeadSha: String(active?.targetHeadSha || payload.targetHeadSha || ''),
      dispatchId: String(active?.dispatchId || payload.dispatchId || ''),
      routing: active?.routing || payload.routing || null,
      handoff: active?.handoff || payload.handoff || null,
      verdictNudged: Boolean(active?.verdictNudged ?? payload.verdictNudged ?? false),
      priorReviewSummary: String(active?.priorReviewSummary || payload.priorReviewSummary || ''),
      priorReviewFullChars: Number(active?.priorReviewFullChars || payload.priorReviewFullChars || 0),
      priorReviewTruncated: Boolean(active?.priorReviewTruncated ?? payload.priorReviewTruncated ?? false),
    }
    const isCurrentReview = row => Boolean(
      row
      && row.phase === 'reviewing'
      && (!sid || row.reviewSessionId === sid),
    )

    const stampApplied = appliedAt => {
      if (!rid) return
      outboxConflicts.delete(rid)
      outboxHeldByStop.delete(rid)
      pendingReviewNudges.delete(rid)
      settledRuns.add(rid)
      if (settledRuns.size > 5000) settledRuns.delete(settledRuns.values().next().value)
      try {
        runtime?.markOutboxApplied?.(rid, appliedAt)
      } catch (err) {
        log?.warn?.('[core] markOutboxApplied deferred (review)', { runId: rid, error: String(err?.message || err) })
        scheduleOutboxRetry()
      }
    }

    const todo = db.getTodo(todoId)
    if (!todo) {
      if (rid) {
        try {
          const at = clock()
          db.recordAppliedSettlement({
            runId: rid, sessionId: sid, topicId: '', todoId: String(todoId || ''), terminalKind,
            result: { stage: 'review', missing: true }, appliedAt: at,
          })
          stampApplied(at)
        } catch (err) {
          if (isSqliteLockError(err)) { scheduleOutboxRetry(); return { deferred: true, locked: true, terminalKind, error: String(err?.message || err) } }
          throw err
        }
      }
      return { missing: true, terminalKind }
    }
    if (!isCurrentReview(todo)) {
      if (rid) {
        try {
          const at = clock()
          db.recordAppliedSettlement({
            runId: rid, sessionId: sid, topicId: todo.topicId || '', todoId: todo.id, terminalKind,
            result: { stage: 'review', superseded: true, currentPhase: todo.phase }, appliedAt: at,
          })
          stampApplied(at)
        } catch (err) {
          if (isSqliteLockError(err)) { scheduleOutboxRetry(); return { deferred: true, locked: true, terminalKind, error: String(err?.message || err) } }
          throw err
        }
      }
      return { superseded: true, terminalKind }
    }
    const project = db.getProject(todo.projectId)

    if (terminalKind === 'completed') {
      const reply = (authOutbox && typeof payload.reply === 'string') ? payload.reply : readLastAssistantReply(sid)
      const displayReply = materializeRunText(todo, reply)
      const parsed = parseReviewVerdict(reply)
      const displayTrimmed = displayReply.trim()
      let summaryFullChars = displayTrimmed.length
      let summaryTruncated = summaryFullChars > REVIEW_SUMMARY_CHARS
      if (displayReply !== reply) parsed.summary = clampText(displayTrimmed, REVIEW_SUMMARY_CHARS)
      const strippedNudgeReply = displayTrimmed.replace(/VERDICT\s*:\s*(APPROVED|CHANGES_REQUESTED)\b/gi, '').trim()
      if (effectiveActive.verdictNudged && effectiveActive.priorReviewSummary && strippedNudgeReply.length < 40) {
        const combined = `${effectiveActive.priorReviewSummary}\n\n${displayTrimmed}`.trim()
        const priorFull = Number(effectiveActive.priorReviewFullChars) || effectiveActive.priorReviewSummary.length
        summaryFullChars = effectiveActive.priorReviewTruncated
          ? priorFull + (displayTrimmed ? 2 + displayTrimmed.length : 0)
          : combined.length
        summaryTruncated = Boolean(effectiveActive.priorReviewTruncated) || combined.length > REVIEW_SUMMARY_CHARS
        parsed.summary = clampText(combined, REVIEW_SUMMARY_CHARS)
      }
      parsed.summaryFullChars = summaryFullChars
      parsed.summaryTruncated = summaryTruncated

      let binding = todo.worktreePath
        ? await readReviewBinding(todo.worktreePath, { repoPath: project?.repoPath })
        : { headSha: effectiveActive.targetHeadSha, clean: true, dirtyCount: 0, dirtyFiles: [] }
      if (todo.worktreePath && !isWorkspaceProject(project)) {
        binding = await attachUiChangeSinceConfirm(todo, project, binding)
      }
      const reviewSettleDrift = await readTodoBaseDrift(todo, project)
      if (disposed) return { skipped: true }
      const preTxTodo = db.getTodo(todoId)
      if (!isCurrentReview(preTxTodo)) {
        if (rid) {
          try {
            const at = clock()
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: preTxTodo?.topicId || '', todoId, terminalKind: 'completed',
              result: { stage: 'review', superseded: true, currentPhase: preTxTodo?.phase || '' }, appliedAt: at,
            })
            stampApplied(at)
          } catch (err) {
            if (isSqliteLockError(err)) { scheduleOutboxRetry(); return { deferred: true, locked: true, terminalKind: 'completed', error: String(err?.message || err) } }
            throw err
          }
        }
        return { superseded: true, terminalKind: 'completed' }
      }

      const boundSha = effectiveActive.targetHeadSha || binding.headSha || ''
      const staleWorktree = Boolean(
        preTxTodo.worktreePath
        && effectiveActive.targetHeadSha
        && (!binding.clean || binding.headSha !== effectiveActive.targetHeadSha),
      )

      // Turn-1 INCONCLUSIVE auto-nudge (live only): commit Turn-1 chat + ledger and launch Turn-2 with settlement metadata.
      // Deduplicate by original runId so core DB write-lock retries reuse the already-launched nudgeRunId without re-calling runtime.run().
      if (!staleWorktree && parsed.verdict === 'INCONCLUSIVE' && !effectiveActive.verdictNudged && !fromBoot && runtime && preTxTodo.reviewSessionId) {
        const existingNudge = rid ? pendingReviewNudges.get(rid) : null
        let nudgeRunId = String(existingNudge?.nudgeRunId || '')
        let nudgeLaunched = Boolean(existingNudge)
        let nudgeErr = null
        if (!nudgeLaunched) {
          const reviewer = effectiveActive.agentId ? db.getAgent(effectiveActive.agentId) : null
          const revConfigs = reviewer ? normalizeModelConfigs(reviewer.modelConfigs, reviewer) : []
          const revCfg = revConfigs.find(c => c.id === effectiveActive.configId) || revConfigs[0] || null
          const nudgePrompt = '你的上一条审查回复未包含必需的结构化裁决行。请勿修改任何文件，直接在最后一行独占输出 `VERDICT: APPROVED` 或 `VERDICT: CHANGES_REQUESTED`（若需返工请附具体文件路径与修复建议）。'
          try {
            const launched = runtime.run(preTxTodo.reviewSessionId, nudgePrompt, {
              ...(revCfg ? { modelConfig: revCfg } : {}),
              settlement: {
                stage: 'review',
                todoId,
                agentId: effectiveActive.agentId,
                configId: effectiveActive.configId,
                dispatchId: effectiveActive.dispatchId,
                targetHeadSha: effectiveActive.targetHeadSha,
                triedConfigIds: effectiveActive.triedConfigIds,
                routing: effectiveActive.routing,
                handoff: effectiveActive.handoff,
                verdictNudged: true,
                priorReviewSummary: parsed.summary,
                priorReviewFullChars: summaryFullChars,
                priorReviewTruncated: summaryTruncated,
              },
            })
            if (launched) {
              nudgeLaunched = true
              nudgeRunId = String(launched?.run_id || '')
              if (rid) {
                pendingReviewNudges.set(rid, {
                  todoId,
                  sessionId: preTxTodo.reviewSessionId,
                  nudgeRunId,
                  createdAt: clock(),
                })
                if (pendingReviewNudges.size > 200) {
                  pendingReviewNudges.delete(pendingReviewNudges.keys().next().value)
                }
              }
            }
          } catch (err) {
            nudgeErr = err
          }
        }
        if (nudgeLaunched) {
          const appliedAt = clock()
          const nudgeEvents = []
          let nudgeTx
          try {
            nudgeTx = db.withTransaction('todo_review_nudge', () => {
              if (rid) {
                const existing = db.getAppliedSettlement(rid)
                if (existing) return { alreadyApplied: true, appliedAt: existing.appliedAt }
              }
              const latestTodo = db.getTodo(todoId)
              if (!isCurrentReview(latestTodo)) {
                if (rid) {
                  db.recordAppliedSettlement({
                    runId: rid, sessionId: sid, topicId: latestTodo?.topicId || '', todoId, terminalKind: 'completed',
                    result: { stage: 'review', superseded: true, currentPhase: latestTodo?.phase || '' }, appliedAt,
                  })
                }
                return { superseded: true, appliedAt }
              }
              releaseCooldownOnSuccess(effectiveActive.agentId, effectiveActive.configId, nudgeEvents)
              if (reply) db.appendTodoChat(todoId, { role: 'assistant', src: 'review', text: displayReply, runId: rid })
              db.appendTodoTimeline(todoId, '独立审查回复缺少 VERDICT 裁决行，内核已自动追问一次确认结论', { reviewDispatchId: effectiveActive.dispatchId })
              if (rid) {
                db.recordAppliedSettlement({
                  runId: rid, sessionId: sid, topicId: latestTodo.topicId || '', todoId, terminalKind: 'completed',
                  result: { stage: 'review', outcome: 'verdict_nudged', nextRunId: nudgeRunId }, appliedAt,
                })
              }
              return { applied: true, appliedAt }
            })
          } catch (err) {
            if (isSqliteLockError(err)) {
              if (rid) settledRuns.delete(rid)
              log?.warn?.('[core] todo review nudge settlement deferred (database locked)', {
                todoId, runId: rid, nudgeRunId, error: String(err?.message || err),
              })
              scheduleOutboxRetry()
              return { deferred: true, locked: true, terminalKind: 'completed', error: String(err?.message || err) }
            }
            throw err
          }
          stampApplied(nudgeTx?.appliedAt || appliedAt)
          if (nudgeTx?.applied) {
            emitCollectedEvents(nudgeEvents)
            const nudgeAuth = nudgeRunId ? runtime?.getAuthoritativeRunState?.(nudgeRunId) : null
            const nudgeEnded = Boolean(
              nudgeAuth && (nudgeAuth.status === 'completed' || nudgeAuth.status === 'failed' || nudgeAuth.status === 'stopped'),
            )
            if (!nudgeEnded) {
              activeReviews.set(todoId, {
                ...effectiveActive,
                runId: nudgeRunId,
                verdictNudged: true,
                priorReviewSummary: parsed.summary,
                priorReviewFullChars: summaryFullChars,
                priorReviewTruncated: summaryTruncated,
              })
              watchStall(todoId, preTxTodo.reviewSessionId, 'reviewing')
            } else {
              scheduleOutboxRetry(50)
            }
            return { applied: true, outcome: 'verdict_nudged', terminalKind: 'completed', skipDrain: true }
          }
          return {
            alreadyApplied: Boolean(nudgeTx?.alreadyApplied),
            superseded: Boolean(nudgeTx?.superseded),
            terminalKind: 'completed',
            skipDrain: true,
          }
        }
        // Auto-nudge failed to launch; fall through to INCONCLUSIVE settlement with note.
        effectiveActive.nudgeFailedNote = `独立审查自动追问失败（${clampText(String(nudgeErr?.message || nudgeErr), 160)}），将直接退回待验收`
      }

      const appliedAt = clock()
      const eventsToEmit = []
      let txResult
      try {
        txResult = db.withTransaction('todo_review_settlement', () => {
          if (rid) {
            const existing = db.getAppliedSettlement(rid)
            if (existing) return { alreadyApplied: true, existing, appliedAt: existing.appliedAt }
          }
          const latestTodo = db.getTodo(todoId)
          if (!isCurrentReview(latestTodo)) {
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: latestTodo?.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'review', superseded: true, currentPhase: latestTodo?.phase || '' }, appliedAt,
              })
            }
            return { superseded: true, appliedAt }
          }
          releaseCooldownOnSuccess(effectiveActive.agentId, effectiveActive.configId, eventsToEmit)
          if (reply) db.appendTodoChat(todoId, { role: 'assistant', src: 'review', text: displayReply, runId: rid })

          const reviewerModel = String(
            liveEvent?.model
            || payload.model
            || latestTodo.reviewModelState?.actualModelId
            || latestTodo.reviewModelState?.requestedModel
            || '',
          )
          const priorHandoff = effectiveActive.handoff || null
          const reviewObj = {
            verdict: parsed.verdict,
            explicit: parsed.explicit,
            summary: parsed.summary,
            summaryFullChars,
            summaryTruncated,
            reviewerAgentId: effectiveActive.agentId,
            reviewerModel,
            headSha: boundSha,
            reviewedAt: appliedAt,
            ...(priorHandoff?.previousHeadSha ? { previousHeadSha: priorHandoff.previousHeadSha } : {}),
            ...(priorHandoff?.previousChangesRequestedSummary ? {
              previousChangesRequestedSummary: priorHandoff.previousChangesRequestedSummary,
              ...(priorHandoff.previousChangesRequestedHeadSha ? { previousChangesRequestedHeadSha: priorHandoff.previousChangesRequestedHeadSha } : {}),
              ...(priorHandoff.previousChangesRequestedAt ? { previousChangesRequestedAt: priorHandoff.previousChangesRequestedAt } : {}),
              ...(priorHandoff.previousSummaryFullChars ? { previousSummaryFullChars: priorHandoff.previousSummaryFullChars } : {}),
              ...(priorHandoff.previousSummaryTruncated ? { previousSummaryTruncated: true } : {}),
            } : {}),
            ...(priorHandoff ? {
              handoff: {
                status: priorHandoff.status,
                previousHeadSha: priorHandoff.previousHeadSha,
                commitCount: priorHandoff.commitCount,
                rewritten: priorHandoff.rewritten,
              },
            } : {}),
            ...(effectiveActive.routing && (effectiveActive.routing.reason || effectiveActive.routing.crossFamily || effectiveActive.routing.quota) ? { routing: effectiveActive.routing } : {}),
            ...(staleWorktree ? { stale: true, dirtyFiles: binding.dirtyFiles || [] } : {}),
          }

          if (staleWorktree) {
            const dirtyNote = Array.isArray(binding.dirtyFiles) && binding.dirtyFiles.length
              ? `（未提交文件：${binding.dirtyFiles.slice(0, 6).join(', ')}）`
              : ''
            const reason = `审查期间工作树发生变更，审查结论已失效${dirtyNote}`
            const failedPhase = canTransition(latestTodo.phase, 'BUILD_FAILED') ? transitionPhase(latestTodo.phase, 'BUILD_FAILED') : 'failed'
            const invalidated = db.updateTodo(todoId, {
              phase: failedPhase,
              reviewSha: '',
              review: { ...reviewObj, staleReason: reason },
              lastError: reason,
              timeline: [...(latestTodo.timeline || []), { at: appliedAt, event: reason }],
            })
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: invalidated.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'review', outcome: 'stale', phase: failedPhase, headSha: boundSha }, appliedAt,
              })
            }
            eventsToEmit.push({
              type: 'core.todo.review.stale',
              payload: { todo: invalidated, review: invalidated.review, expectedHeadSha: effectiveActive.targetHeadSha, observedHeadSha: binding.headSha, clean: binding.clean, dirtyFiles: binding.dirtyFiles || [] },
            })
            return { applied: true, outcome: 'stale', todo: invalidated, reason, appliedAt }
          }

          if (parsed.verdict === 'INCONCLUSIVE') {
            const reviewPhase = canTransition(latestTodo.phase, 'CANCEL') ? transitionPhase(latestTodo.phase, 'CANCEL') : 'review'
            const inconclusive = db.updateTodo(todoId, {
              phase: reviewPhase,
              reviewSha: '',
              review: reviewObj,
              timeline: [
                ...(latestTodo.timeline || []),
                ...(effectiveActive.nudgeFailedNote ? [{ at: appliedAt, event: effectiveActive.nudgeFailedNote }] : []),
                { at: appliedAt, event: '独立审查未输出明确 VERDICT 裁决，退回待验收（未消耗返工次数）' },
              ],
            })
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: inconclusive.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'review', outcome: 'inconclusive', phase: reviewPhase }, appliedAt,
              })
            }
            eventsToEmit.push({ type: 'core.todo.review.inconclusive', payload: { todo: inconclusive, review: reviewObj } })
            return { applied: true, outcome: 'inconclusive', todo: inconclusive, reviewObj, appliedAt }
          }

          if (parsed.verdict === 'APPROVED') {
            const nextPhase = canTransition(latestTodo.phase, 'REVIEW_APPROVED') ? transitionPhase(latestTodo.phase, 'REVIEW_APPROVED') : 'review'
            const approved = db.updateTodo(todoId, {
              phase: nextPhase,
              reviewSha: boundSha,
              review: reviewObj,
              timeline: [...(latestTodo.timeline || []), { at: appliedAt, event: `独立审查通过（VERDICT: APPROVED${boundSha ? `, ${boundSha.slice(0, 8)}` : ''}）` }],
            })
            eventsToEmit.push({ type: 'core.todo.review.approved', payload: { todo: approved, review: reviewObj } })
            const deployHumanGate = Boolean(
              isDeployKind(approved.kind)
              && project?.requireHumanForDeploy !== false
              && !approved.deployApprovedAt,
            )
            const reviewLiveBinding = approved.worktreePath && !isWorkspaceProject(project)
              ? {
                  headSha: boundSha || binding.headSha || '',
                  clean: Boolean(binding.clean),
                  dirtyFiles: binding.dirtyFiles || [],
                  ...(typeof binding.uiChangedSinceConfirm === 'boolean' ? { uiChangedSinceConfirm: binding.uiChangedSinceConfirm } : {}),
                }
              : null
            let approvedSnap = null
            try {
              approvedSnap = buildHostDeliverySnapshotSync(approved, { liveBinding: reviewLiveBinding, baseDrift: reviewSettleDrift })
            } catch (snapErr) {
              if (isSqliteLockError(snapErr)) throw snapErr
              log?.warn?.('[core] post-review delivery snapshot failed', { todoId, error: String(snapErr?.message || snapErr) })
            }
            const uiHumanGate = Boolean(approvedSnap?.deliveryState?.uiConfirmPending)
            const canAutoMerge = Boolean(project?.autoMergeAfterReview && !deployHumanGate && !uiHumanGate)
            if (!canAutoMerge) {
              try {
                const trigger = deployHumanGate
                  ? 'review_approved_deploy_redline'
                  : (uiHumanGate ? 'review_approved_ui_confirm' : 'review_approved_manual_merge')
                syncTodoDeliveryCardWithSnapshot(approved, project, approvedSnap, { trigger, liveBinding: reviewLiveBinding, baseDrift: reviewSettleDrift, eventsToEmit })
              } catch (dlvErr) {
                if (isSqliteLockError(dlvErr)) throw dlvErr
                log?.warn?.('[core] review_approved delivery card sync skipped', { todoId, error: String(dlvErr?.message || dlvErr) })
              }
            }
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: approved.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'review', outcome: 'approved', verdict: 'APPROVED', phase: nextPhase, reviewSha: boundSha, canAutoMerge }, appliedAt,
              })
            }
            return {
              applied: true,
              outcome: 'approved',
              todo: approved,
              reviewObj,
              deployHumanGate,
              uiHumanGate,
              canAutoMerge,
              reviewLiveBinding,
              appliedAt,
            }
          }

          // CHANGES_REQUESTED
          const nextReworkCount = Number(latestTodo.reworkCount || 0) + 1
          const maxAutoReworks = db.getSettings().maxAutoReworks ?? REWORK_STREAK_THRESHOLD
          if (nextReworkCount > maxAutoReworks) {
            const question = {
              title: `已连续返工 ${latestTodo.reworkCount || 0} 次（达上限 ${maxAutoReworks}），请拍板是否继续返工或人工介入`,
              why: clampText(parsed.summary || '独立审查再次要求返工', 600),
              recommendation: '先查看最新审查意见并补充更明确约束，再继续返工或关闭卡片。',
              options: [
                { id: 'continue', label: '补充说明并继续返工' },
                { id: 'review', label: '人工接管评审' },
              ],
              askedAt: appliedAt,
              answeredAt: 0,
              answeredOptionId: '',
              answeredText: '',
            }
            const confirmPhase = canTransition(latestTodo.phase, 'ASK_QUESTION')
              ? transitionPhase(latestTodo.phase, 'ASK_QUESTION')
              : 'confirm'
            const escalated = db.updateTodo(todoId, {
              phase: confirmPhase,
              reviewSha: '',
              review: reviewObj,
              reworkCount: nextReworkCount,
              question,
              timeline: [...(latestTodo.timeline || []), { at: appliedAt, event: `独立审查第 ${nextReworkCount} 次要求返工，已超过自动返工上限（${maxAutoReworks}），转入待你拍板（confirm）` }],
            })
            recordTodoJournal(escalated, {
              eventKind: 'rework_limit',
              finalStatus: 'confirm',
              summary: `自动返工达上限 (${maxAutoReworks})：${parsed.summary || ''}`,
              actor: effectiveActive.agentId || 'reviewer',
              idempotencyKey: `${escalated.id}:rework_limit:${nextReworkCount}`,
            })
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: escalated.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'review', outcome: 'rework_limit', verdict: 'CHANGES_REQUESTED', phase: confirmPhase, reworkCount: nextReworkCount }, appliedAt,
              })
            }
            eventsToEmit.push({ type: 'core.todo.review.changes_requested', payload: { todo: escalated, review: reviewObj, reworkLimitReached: true } })
            eventsToEmit.push({ type: 'core.todo.question', payload: { todo: escalated, question } })
            return { applied: true, outcome: 'rework_limit', todo: escalated, reviewObj, maxAutoReworks, nextReworkCount, appliedAt }
          }

          const nextPhase = canTransition(latestTodo.phase, 'REVIEW_CHANGES_REQUESTED')
            ? transitionPhase(latestTodo.phase, 'REVIEW_CHANGES_REQUESTED')
            : 'review'
          const parkedReview = db.updateTodo(todoId, {
            phase: nextPhase,
            reviewSha: '',
            review: reviewObj,
            reworkCount: nextReworkCount,
            timeline: [
              ...(latestTodo.timeline || []),
              {
                at: appliedAt,
                event: `独立审查要求返工（VERDICT: CHANGES_REQUESTED，第 ${nextReworkCount}/${maxAutoReworks} 次），已停靠待处理等待总管调度返工`,
              },
            ],
          })
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: parkedReview.topicId || '', todoId, terminalKind: 'completed',
              result: { stage: 'review', outcome: 'changes_requested', verdict: 'CHANGES_REQUESTED', phase: nextPhase, reworkCount: nextReworkCount }, appliedAt,
            })
          }
          eventsToEmit.push({ type: 'core.todo.review.changes_requested', payload: { todo: parkedReview, review: reviewObj } })
          return { applied: true, outcome: 'changes_requested', todo: parkedReview, reviewObj, maxAutoReworks, nextReworkCount, appliedAt }
        })
      } catch (err) {
        if (isSqliteLockError(err)) {
          if (rid) settledRuns.delete(rid)
          log?.warn?.('[core] todo review settlement deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
          scheduleOutboxRetry()
          return { deferred: true, locked: true, terminalKind: 'completed', error: String(err?.message || err) }
        }
        throw err
      }

      stampApplied(txResult.appliedAt || appliedAt)
      if (!fromBoot) emitCollectedEvents(eventsToEmit)

      if (txResult.applied) {
        if (txResult.outcome === 'stale' && !fromBoot) {
          await wakeManagingTopic(txResult.todo, 'review_stale', txResult.reason, { baseDrift: reviewSettleDrift })
        } else if (txResult.outcome === 'inconclusive' && !fromBoot) {
          await wakeManagingTopic(txResult.todo, 'review_inconclusive', '独立审查未输出明确的 VERDICT（APPROVED / CHANGES_REQUESTED），请查看审查输出后决定重审或返工', { baseDrift: reviewSettleDrift })
        } else if (txResult.outcome === 'approved') {
          if (txResult.canAutoMerge && (!fromBoot || drainOnStartup)) {
            return {
              ...txResult,
              terminalKind: 'completed',
              autoMergePlan: {
                todoId,
                project,
                approved: txResult.todo,
                reviewLiveBinding: txResult.reviewLiveBinding,
                reviewSettleDrift,
                fromBoot,
              },
            }
          }
          if (!fromBoot) {
            const detail = txResult.deployHumanGate
              ? '独立审查已通过，但本卡受部署人工红线保护，需用户在看板人工放行后再收口'
              : txResult.uiHumanGate
                ? '独立审查已通过，但本卡含 UI 改动或截图待人工确认，已生成待拍板交付卡等待用户确认后合入'
                : (isWorkspaceProject(project) ? '独立审查通过，交付文件待验收' : '独立审查通过，可合入主分支')
            await wakeManagingTopic(txResult.todo, 'review_approved', detail, { baseDrift: reviewSettleDrift })
          }
        } else if (txResult.outcome === 'rework_limit' && !fromBoot) {
          const escalatedSummary = [parsed.summary, formatReviewSummaryTruncationNote(txResult.reviewObj, txResult.todo)].filter(Boolean).join('\n')
          await wakeManagingTopic(txResult.todo, 'rework_limit_reached', `已达自动返工上限（${txResult.maxAutoReworks} 次），请结合以下审查意见决定下一步：\n${escalatedSummary}`, { baseDrift: reviewSettleDrift })
        } else if (txResult.outcome === 'changes_requested' && !fromBoot) {
          const pivotNotice = txResult.nextReworkCount >= 2
            ? `提示：本卡已连续第 ${txResult.nextReworkCount} 次被审查打回，请先核查根因并调整方案/拆卡，勿原样重试。`
            : '卡片已停靠在待处理（review），请结合审查意见调用 message_todo 或 run_build 安排返工。'
          await wakeManagingTopic(
            txResult.todo,
            'review_changes_requested',
            [pivotNotice, parsed.summary, formatReviewSummaryTruncationNote(txResult.reviewObj, txResult.todo)].filter(Boolean).join('\n'),
            { baseDrift: reviewSettleDrift },
          )
        }
      }
      return { ...txResult, terminalKind: 'completed' }
    }

    const userAborted = terminalKind === 'stopped'
      || Boolean(payload.userAborted)
      || (terminalKind === 'failed' && isUserAbortedFailure(liveEvent || payload.failure || {}, liveEvent?.error || payload.error || authRun?.error || ''))

    if (terminalKind === 'failed' && !userAborted) {
      const errText = String(liveEvent?.error || payload.error || authRun?.error || '审查会话异常结束')
      const reviewer = effectiveActive.agentId ? db.getAgent(effectiveActive.agentId) : null
      const stopReason = String(liveEvent?.stop_reason || payload.stopReason || payload.failure?.stopReason || '')
      const abnormalStop = acpStopFailure(stopReason)
      let failure = abnormalStop || payload.diagnosedFailure || null
      if (!failure) {
        const diagInput = liveEvent || (payload.failure ? { error_code: payload.failure.code, remedy: payload.failure.remedy, matched_rule_id: payload.failure.matchedRuleId, stop_reason: stopReason } : {})
        failure = (await diagnoseRunFailure(diagInput, errText, reviewer, { todoId })).failure
        if (rid) runtime?.updateRunSettlementMeta?.(rid, { diagnosing: false, diagnosedFailure: failure })
      }
      if (disposed || shuttingDown) return { skipped: true }
      const latestTodo = db.getTodo(todoId)
      if (!isCurrentReview(latestTodo)) {
        if (rid) {
          const at = clock()
          try {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: latestTodo?.topicId || '', todoId, terminalKind: 'failed',
              result: { stage: 'review', superseded: true, currentPhase: latestTodo?.phase || '' }, appliedAt: at,
            })
            stampApplied(at)
          } catch (err) {
            if (isSqliteLockError(err)) { scheduleOutboxRetry(); return { deferred: true, locked: true, terminalKind: 'failed', error: String(err?.message || err) } }
            throw err
          }
        }
        return { superseded: true, terminalKind: 'failed' }
      }
      const cls = resolveEffectiveModelFailure(errText, failure)
      const quotaKind = quotaFailureKind(failure, cls)
      const quotaLimit = db.getSettings().quotaFailLimit
      const wouldReachQuotaLimit = Boolean(quotaKind && (Number(latestTodo.quotaFailCount || 0) + 1 >= quotaLimit))

      if (!fromBoot && !abnormalStop && cls.switchable && reviewer?.autoFallback && !wouldReachQuotaLimit) {
        const tried = mergeTriedConfigIds(effectiveActive.triedConfigIds, effectiveActive.configId)
        let fallback = null
        let failoverAt = 0
        const prepEvents = []
        try {
          db.withTransaction('review_failover_prep', () => {
            if (rid && db.getAppliedSettlement(rid)) return
            const cur = db.getTodo(todoId)
            if (!isCurrentReview(cur)) return
            const candidate = selectNextFallbackConfig({
              agent: reviewer,
              failedConfigId: effectiveActive.configId,
              cooldowns: db.listCooldownsForAgent(reviewer.id),
              quotaSnapshots: db.listQuotaProviders(),
              avoidFamily: resolveTodoBuildModelInfo(cur, project)?.family || '',
              nowMs: clock(),
              excludeConfigIds: tried,
            })
            if (!candidate) return
            failoverAt = clock()
            countQuotaFailure(todoId, quotaKind, errText, prepEvents)
            db.recordConfigCooldown({
              agentId: reviewer.id,
              configId: effectiveActive.configId,
              category: quotaKind === 'quota' ? QUOTA_COOLDOWN_CATEGORY : cls.category,
              reason: errText,
            })
            if (quotaKind === 'quota') syncQuotaPause(reviewer, failoverAt, prepEvents)
            db.appendTodoTimeline(todoId, `审查故障（${cls.label}），自动切换至 ${formatConfigLabel(candidate.config, candidate.index)} 重审`)
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: cur.topicId || '', todoId, terminalKind: 'failed',
                result: { stage: 'review', failover: true, fallbackConfigId: candidate.config.id }, appliedAt: failoverAt,
              })
            }
            fallback = candidate
          })
        } catch (err) {
          if (isSqliteLockError(err)) {
            if (rid) settledRuns.delete(rid)
            log?.warn?.('[core] review failover prep deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
            scheduleOutboxRetry()
            return { deferred: true, locked: true, terminalKind: 'failed', error: String(err?.message || err) }
          }
          throw err
        }
        if (fallback) {
          stampApplied(failoverAt || clock())
          emitCollectedEvents(prepEvents)
          await runIndependentReview({
            todoId,
            reviewerAgentId: reviewer.id,
            configId: fallback.config.id,
            explicitConfig: true,
            triedConfigIds: tried,
          })
          return { applied: true, failover: true, terminalKind: 'failed' }
        }
      }

      const reviewFailDrift = await readTodoBaseDrift(latestTodo, project)
      const appliedAt = clock()
      const eventsToEmit = []
      let txResult
      try {
        txResult = db.withTransaction('todo_review_settlement', () => {
          if (rid) {
            const existing = db.getAppliedSettlement(rid)
            if (existing) return { alreadyApplied: true, existing, appliedAt: existing.appliedAt }
          }
          const freshLatestTodo = db.getTodo(todoId)
          if (!isCurrentReview(freshLatestTodo)) {
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: freshLatestTodo?.topicId || '', todoId, terminalKind: 'failed',
                result: { stage: 'review', superseded: true, currentPhase: freshLatestTodo?.phase || '' }, appliedAt,
              })
            }
            return { superseded: true, appliedAt }
          }
          countQuotaFailure(todoId, quotaKind, errText, eventsToEmit)
          if (quotaKind === 'quota' && reviewer && effectiveActive.configId) {
            db.recordConfigCooldown({ agentId: reviewer.id, configId: effectiveActive.configId, category: QUOTA_COOLDOWN_CATEGORY, reason: errText })
            syncQuotaPause(reviewer, appliedAt, eventsToEmit)
          }
          const curAfterQuota = db.getTodo(todoId)
          const failedPhase = canTransition(curAfterQuota.phase, 'BUILD_FAILED') ? transitionPhase(curAfterQuota.phase, 'BUILD_FAILED') : 'failed'
          const storedError = clampText(errText, MAX_LAST_ERROR_CHARS)
          const timelineEntry = {
            at: appliedAt,
            event: `独立审查失败：${errText}${failure.remedy ? `（建议处置：${failure.remedy}）` : ''}`,
            kind: 'run.failed',
            error: storedError,
            errorCode: failure.code,
            remedy: failure.remedy,
            matchedRuleId: failure.matchedRuleId,
          }
          if (abnormalStop && db.getTodoQueueItem(todoId)) {
            holdBuildForRetry(curAfterQuota, effectiveActive)
            timelineEntry.event += '。已保留未送达的指令，等待明确重试或返工'
          }
          const failedTodo = db.updateTodo(todoId, {
            phase: failedPhase,
            lastError: storedError,
            timeline: [...(curAfterQuota.timeline || []), timelineEntry],
          })
          recordTodoJournal(failedTodo, {
            eventKind: 'review_failed',
            finalStatus: 'failed',
            summary: `独立审查失败：${errText}`,
            actor: effectiveActive.agentId || 'reviewer',
            idempotencyKey: `${failedTodo.id}:review_failed:${rid || failedTodo.updatedAt}`,
          })
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: failedTodo.topicId || '', todoId, terminalKind: 'failed',
              result: { stage: 'review', outcome: 'failed', phase: failedPhase, errorCode: failure.code }, appliedAt,
            })
          }
          eventsToEmit.push({
            type: 'core.todo.review.failed',
            payload: {
              todo: failedTodo,
              error: errText,
              errorCode: failure.code,
              remedy: failure.remedy,
              matchedRuleId: failure.matchedRuleId,
            },
          })
          return { applied: true, outcome: 'failed', todo: failedTodo, appliedAt }
        })
      } catch (err) {
        if (isSqliteLockError(err)) {
          if (rid) settledRuns.delete(rid)
          log?.warn?.('[core] todo review failure settlement deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
          scheduleOutboxRetry()
          return { deferred: true, locked: true, terminalKind: 'failed', error: String(err?.message || err) }
        }
        throw err
      }

      stampApplied(txResult.appliedAt || appliedAt)
      if (!fromBoot) emitCollectedEvents(eventsToEmit)
      if (txResult.applied && !fromBoot) {
        await wakeManagingTopic(txResult.todo, 'review_failed', failure.remedy ? `独立审查失败：${errText}\n建议处置：${failure.remedy}` : `独立审查失败：${errText}`, { baseDrift: reviewFailDrift })
      }
      return { ...txResult, terminalKind: 'failed' }
    }

    // Stopped (or user-aborted) review
    const appliedAt = clock()
    const eventsToEmit = []
    let txResult
    try {
      txResult = db.withTransaction('todo_review_settlement', () => {
        if (rid) {
          const existing = db.getAppliedSettlement(rid)
          if (existing) return { alreadyApplied: true, existing, appliedAt: existing.appliedAt }
        }
        const curStopped = db.getTodo(todoId)
        if (!isCurrentReview(curStopped)) {
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: curStopped?.topicId || '', todoId, terminalKind: 'stopped',
              result: { stage: 'review', superseded: true, currentPhase: curStopped?.phase || '' }, appliedAt,
            })
          }
          return { superseded: true, appliedAt }
        }
        const nextPhase = canTransition(curStopped.phase, 'CANCEL') ? transitionPhase(curStopped.phase, 'CANCEL') : 'review'
        const stopped = db.updateTodo(todoId, {
          phase: nextPhase,
          timeline: [...(curStopped.timeline || []), { at: appliedAt, event: '独立审查已中止，退回待验收（review）' }],
        })
        if (rid) {
          db.recordAppliedSettlement({
            runId: rid, sessionId: sid, topicId: stopped.topicId || '', todoId, terminalKind: 'stopped',
            result: { stage: 'review', outcome: 'stopped', phase: nextPhase }, appliedAt,
          })
        }
        eventsToEmit.push({ type: 'core.todo.review.stopped', payload: { todo: stopped, sessionId: sid, runId: rid } })
        return { applied: true, outcome: 'stopped', todo: stopped, appliedAt }
      })
    } catch (err) {
      if (isSqliteLockError(err)) {
        if (rid) settledRuns.delete(rid)
        log?.warn?.('[core] todo review stop settlement deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
        scheduleOutboxRetry()
        return { deferred: true, locked: true, terminalKind: 'stopped', error: String(err?.message || err) }
      }
      throw err
    }

    stampApplied(txResult.appliedAt || appliedAt)
    if (!fromBoot) emitCollectedEvents(eventsToEmit)
    return { ...txResult, terminalKind: 'stopped' }
  }

  // Execute post-APPROVED autoMergeAfterReview outside todoOutboxInFlight / settlingRuns so repo-serialized mergeBuild never deadlocks.
  async function executeApprovedAutoMerge({ todoId, project, approved, reviewLiveBinding, reviewSettleDrift, fromBoot = false }) {
    if (shuttingDown || disposed) return null
    const cur = db.getTodo(todoId)
    if (!cur || cur.phase !== 'review' || cur.review?.verdict !== 'APPROVED') return null
    try {
      const mergeRes = project?.repoPath && !isWorkspaceProject(project)
        ? await enqueueRepoAutoMerge(canonicalRepoKey(project.repoPath), () => mergeBuild({ todoId, autoMerged: true }))
        : await mergeBuild({ todoId, autoMerged: true })
      if (!mergeRes?.merge && !mergeRes?.deferred && !fromBoot) {
        const doneTodo = mergeRes?.todo || db.getTodo(todoId) || approved
        const doneDetail = isWorkspaceProject(project)
          ? '独立审查通过，已完成并关闭验收（文件夹 workspace 项目）'
          : '独立审查通过，已完成并关闭验收'
        await wakeManagingTopic(doneTodo, 'completed', doneDetail)
      }
      return mergeRes
    } catch (err) {
      const errMsg = String(err?.message || err)
      log?.warn?.('[core] autoMergeAfterReview failed', { todoId, error: errMsg })
      const afterFail = db.getTodo(todoId) || approved
      if (afterFail.phase === 'review') {
        try {
          const failSnap = buildHostDeliverySnapshotSync(afterFail, { liveBinding: reviewLiveBinding, baseDrift: reviewSettleDrift })
          syncTodoDeliveryCardWithSnapshot(afterFail, project, failSnap, { trigger: 'auto_merge_failed', liveBinding: reviewLiveBinding, baseDrift: reviewSettleDrift })
        } catch {}
        if (!fromBoot) {
          const action = isWorkspaceProject(project) ? '自动收口' : '自动合入'
          await wakeManagingTopic(afterFail, 'review_approved', `独立审查通过，但${action}未能完成：${errMsg}`, { baseDrift: reviewSettleDrift })
        }
      }
      if (!fromBoot) await drainTodoQueue().catch(() => {})
      return null
    }
  }

  // Consume all pending task-card outbox entries (build / review / merge; idempotent, serialized per todo).
  async function flushPendingTodoOutbox({ todoId = '', sessionId = '', drainAfter = true } = {}) {
    if (disposed || !runtime || typeof runtime.listPendingOutbox !== 'function') {
      return { applied: [], conflicts: [], deferred: [] }
    }
    const isGlobal = !todoId && !sessionId
    if (todoOutboxFlushInFlight && isGlobal) {
      return { applied: [], conflicts: [], deferred: [], coalesced: true }
    }
    if (isGlobal) todoOutboxFlushInFlight = true
    const applied = []
    const conflicts = []
    const deferred = []
    try {
      try { runtime.flushPendingCommits?.() } catch {}
      const pending = runtime.listPendingOutbox({
        ...(todoId ? { todoId: String(todoId) } : {}),
        ...(sessionId ? { sessionId: String(sessionId) } : {}),
      })
      for (const entry of pending) {
        if (!entry.todoId || entry.topicId) continue
        const tid = entry.todoId
        // Skip cards actively being finalized, cancelled, gated, or live-settled by handleRuntimeEvent.
        if (inFlightMerges.has(tid) || cancellingTodos.has(tid) || activeGates.has(tid) || settlingRuns.has(tid) || todoOutboxInFlight.has(tid)) continue

        let autoMergePlan = null
        let postMergeWake = null
        const res = await serializeTodoSettlement(tid, async () => {
          if (disposed || inFlightMerges.has(tid) || cancellingTodos.has(tid) || activeGates.has(tid) || settlingRuns.has(tid)) {
            return { skipped: true }
          }
          const already = db.getAppliedSettlement(entry.runId)
          if (already) {
            try { runtime.markOutboxApplied?.(entry.runId, already.appliedAt) } catch {}
            return { alreadyApplied: true, runId: entry.runId, todoId: already.todoId || tid }
          }
          const ownership = resolveTodoOutboxOwner(entry)
          if (ownership.conflict) {
            const conflictInfo = {
              runId: entry.runId,
              sessionId: ownership.sessionId || entry.sessionId || '',
              todoId: tid,
              stage: ownership.stage,
              reason: ownership.reason,
              candidateTodoIds: ownership.candidateTodoIds || [tid],
              detectedAt: clock(),
            }
            outboxConflicts.set(entry.runId, conflictInfo)
            return { conflict: conflictInfo }
          }
          if (ownership.missing) {
            try { runtime.markOutboxApplied?.(entry.runId, clock()) } catch {}
            return { missing: true, runId: entry.runId }
          }
          if (ownership.superseded) {
            const at = clock()
            try {
              db.recordAppliedSettlement({
                runId: entry.runId,
                sessionId: ownership.sessionId || '',
                topicId: ownership.owner?.topicId || '',
                todoId: tid,
                terminalKind: entry.terminalKind,
                result: { stage: ownership.stage, superseded: true, reason: ownership.reason },
                appliedAt: at,
              })
              settledRuns.add(entry.runId)
              try { runtime.markOutboxApplied?.(entry.runId, at) } catch {}
            } catch (err) {
              if (isSqliteLockError(err)) {
                scheduleOutboxRetry()
                return { result: { deferred: true, locked: true, error: String(err?.message || err) }, ownerId: tid, stage: ownership.stage }
              }
              throw err
            }
            return { superseded: true, runId: entry.runId, todoId: tid }
          }
          // #130 fail-closed: keep failed/stopped build/review outbox pending while an unconfirmed stop is held on this session.
          const pendingCancel = (ownership.stage === 'build' || ownership.stage === 'review')
            && (entry.terminalKind === 'stopped' || entry.terminalKind === 'failed')
            && ownership.sessionId
            && runtime?.pendingCancellation?.(ownership.sessionId)
          if (pendingCancel) {
            if (!outboxHeldByStop.has(entry.runId)) {
              outboxHeldByStop.add(entry.runId)
              pendingCancel.then(() => {
                outboxHeldByStop.delete(entry.runId)
                return flushPendingTodoOutbox({ todoId: ownership.owner.id })
              }).catch(err => log?.warn?.('[core] deferred todo outbox after stop confirm failed', err))
            }
            return { heldByStop: true, runId: entry.runId, todoId: ownership.owner.id }
          }

          todoOutboxInFlight.add(tid)
          try {
            if (ownership.stage === 'merge') {
              const mergeOut = consumeMergeSettlementSync({
                todoId: ownership.owner.id,
                runId: entry.runId,
                outbox: entry,
                fromBoot: false,
              })
              if (mergeOut?.applied) {
                if (mergeOut.terminalKind === 'merge_completed') {
                  postMergeWake = {
                    todo: mergeOut.todo,
                    trigger: 'merged',
                    detail: `已合入 ${mergeOut.merge.baseBranch} (${mergeOut.merge.mergeCommitSha.slice(0, 8)})${mergeOut.skillsLine ? `；${mergeOut.skillsLine}` : ''}`,
                  }
                } else if (mergeOut.terminalKind === 'merge_failed') {
                  postMergeWake = {
                    todo: mergeOut.todo,
                    trigger: 'merge_failed',
                    detail: mergeOut.error,
                    extra: { baseDrift: mergeOut.baseDrift },
                  }
                }
              }
              return { ownerId: ownership.owner.id, stage: 'merge', result: mergeOut }
            }
            if (ownership.stage === 'review') {
              const liveRev = activeReviews.get(tid)
              const matchedLiveRev = (liveRev && (!liveRev.runId || liveRev.runId === entry.runId)) ? liveRev : null
              if (matchedLiveRev) {
                activeReviews.delete(tid)
                forgetStall(tid)
              }
              const revOut = await consumeReviewSettlement({
                todoId: ownership.owner.id,
                runId: entry.runId,
                sessionId: ownership.sessionId,
                active: matchedLiveRev,
                outbox: entry,
                fromBoot: false,
              })
              if (revOut?.autoMergePlan) autoMergePlan = revOut.autoMergePlan
              return { ownerId: ownership.owner.id, stage: 'review', result: revOut }
            }
            const liveBuild = activeBuilds.get(tid)
            const matchedLiveBuild = (liveBuild && (!liveBuild.runId || liveBuild.runId === entry.runId)) ? liveBuild : null
            if (matchedLiveBuild) {
              activeBuilds.delete(tid)
              forgetStall(tid)
            }
            const buildOut = await consumeBuildSettlement({
              todoId: ownership.owner.id,
              runId: entry.runId,
              sessionId: ownership.sessionId,
              active: matchedLiveBuild,
              outbox: entry,
              fromBoot: false,
            })
            return { ownerId: ownership.owner.id, stage: 'build', result: buildOut }
          } finally {
            todoOutboxInFlight.delete(tid)
            if (!activeBuilds.has(tid) && !activeReviews.has(tid)) clearLiveActivity(tid)
          }
        })

        if (res?.conflict) {
          conflicts.push(res.conflict)
        } else if (res?.result?.deferred) {
          deferred.push({ runId: entry.runId, todoId: res.ownerId || tid, stage: res.stage, error: res.result.error })
        } else if (res?.result?.applied) {
          applied.push({ runId: entry.runId, todoId: res.ownerId || tid, stage: res.stage, terminalKind: res.result.terminalKind || entry.terminalKind })
          if (postMergeWake && !shuttingDown) {
            await wakeManagingTopic(postMergeWake.todo, postMergeWake.trigger, postMergeWake.detail, postMergeWake.extra).catch(() => {})
          }
          if (autoMergePlan && !shuttingDown) {
            await executeApprovedAutoMerge(autoMergePlan)
          }
          if (drainAfter && !res.result.skipDrain && !shuttingDown && db.listTodoQueue().length > 0) {
            await drainTodoQueue().catch(() => {})
          }
        }
      }
      return { applied, conflicts, deferred }
    } finally {
      if (isGlobal) todoOutboxFlushInFlight = false
    }
  }

  async function flushPendingOutbox({ topicId = '', todoId = '', sessionId = '', drainAfter = true } = {}) {
    const topicRes = todoId
      ? { applied: [], conflicts: [], deferred: [] }
      : await flushPendingTopicOutbox({ topicId, sessionId, drainAfter })
    const todoRes = topicId
      ? { applied: [], conflicts: [], deferred: [] }
      : await flushPendingTodoOutbox({ todoId, sessionId, drainAfter })
    return {
      applied: [...(topicRes.applied || []), ...(todoRes.applied || [])],
      conflicts: [...(topicRes.conflicts || []), ...(todoRes.conflicts || [])],
      deferred: [...(topicRes.deferred || []), ...(todoRes.deferred || [])],
      topic: topicRes,
      todo: todoRes,
    }
  }

  // Authoritative terminal read for task-card runs (build / review / merge): kernel.sqlite wins over stale core-DB flags.
  function getTodoRunStatus(runId) {
    const rid = String(runId || '').trim()
    if (!rid) return null
    const authoritative = runtime?.getAuthoritativeRunState?.(rid) || null
    const applied = db.getAppliedSettlement(rid)
    const conflict = outboxConflicts.get(rid) || null
    if (!authoritative && !applied && !conflict) return null
    return {
      runId: rid,
      sessionId: authoritative?.sessionId || applied?.sessionId || conflict?.sessionId || '',
      todoId: authoritative?.todoId || applied?.todoId || conflict?.todoId || '',
      stage: authoritative?.stage || applied?.result?.stage || conflict?.stage || '',
      status: authoritative?.status || applied?.terminalKind || '',
      terminalKind: authoritative?.terminalKind || applied?.terminalKind || '',
      reply: authoritative?.reply || '',
      ...(authoritative?.mergeCommitSha || applied?.result?.mergeCommitSha
        ? { mergeCommitSha: authoritative?.mergeCommitSha || applied?.result?.mergeCommitSha }
        : {}),
      outboxPending: Boolean(authoritative?.outboxPending),
      applied: Boolean(applied),
      appliedAt: applied?.appliedAt || authoritative?.appliedAt || null,
      result: applied?.result || null,
      conflict,
      source: authoritative?.source || 'applied_settlements',
    }
  }

  // Finalize a user stop when the caller already holds serializeSessionEvent(sessionId) (non-reentrant inner helper).
  function finalizeTopicStopInLock(topicId, intent) {
    if (intent.result) return intent.result
    const { active, sessionId, dispatchId } = intent
    const current = activeTopicRuns.get(topicId)
    if (stoppingTopics.get(topicId) !== intent || (current && dispatchId && current.dispatchId !== dispatchId)) {
      return intent.result
    }
    try { runtime?.flushPendingCommits?.() } catch {}
    const runId = String(intent.runId || active?.runId || '')
    const authOutbox = runId ? runtime?.getOutboxEntry?.(runId) : null
    const completedDuringStop = Boolean(
      (active && !current)
      || authOutbox?.terminalKind === 'completed'
      || (runId && db.getAppliedSettlement(runId)?.terminalKind === 'completed'),
    )

    if (authOutbox && authOutbox.appliedAt === null) {
      const res = consumeTopicSettlementSync({
        topicId,
        runId,
        sessionId: sessionId || authOutbox.sessionId,
        active: active || null,
        outbox: authOutbox,
        stopIntentOverride: true,
        deferClearStopping: true,
      })
      if (res?.deferred) {
        throw new Error(res.error || 'database is locked')
      }
      if (res?.applied || res?.stopApplied) {
        if (stoppingTopics.get(topicId) === intent) stoppingTopics.delete(topicId)
        const receipt = {
          ok: true,
          topic: res.updated || db.getTopic(topicId),
          clearedAutomated: res.clearedAutomated || { removed: [], remaining: db.listTopicQueue(topicId) },
          queuePaused: Boolean(res.queuePaused),
          remainingQueueCount: Number(res.remainingQueueCount ?? db.listTopicQueue(topicId).length),
        }
        intent.result = receipt
        return receipt
      }
    }

    const eventsToEmit = []
    const appliedAt = clock()
    const txOut = db.withTransaction('topic_stop', () => {
      const wakeIds = collectMetaWakeIds(active)
      for (const wid of wakeIds) {
        db.updateWakeLog(wid, { status: 'dropped' }, { from: ['pending', 'delivered'] })
      }
      const clearedAutomated = dropAutomatedQueue(topicId)
      const remainingQueue = clearedAutomated.remaining
      const shouldPauseQueue = remainingQueue.length > 0
      const updated = settleTopicTurnInTx(topicId, active?.executor || null, { queuePaused: shouldPauseQueue }, eventsToEmit)
      if (runId) {
        const existing = db.getAppliedSettlement(runId)
        if (existing) {
          db.updateAppliedSettlementResult(runId, {
            stopIntentApplied: true,
            queuePaused: shouldPauseQueue,
            remainingQueueCount: remainingQueue.length,
          })
        } else {
          db.recordAppliedSettlement({
            runId,
            sessionId: sessionId || '',
            topicId,
            todoId: '',
            terminalKind: 'stopped',
            result: { stopIntentApplied: true, queuePaused: shouldPauseQueue, remainingQueueCount: remainingQueue.length },
            appliedAt,
          })
        }
      }
      if (!completedDuringStop) {
        eventsToEmit.push({
          type: 'core.topic.run.stopped',
          payload: {
            topicId,
            sessionId: sessionId || '',
            ...(runId ? { runId } : {}),
            queuePaused: shouldPauseQueue,
            clearedAutomated,
            remainingQueueCount: remainingQueue.length,
          },
        })
      }
      return { updated, clearedAutomated, shouldPauseQueue, remainingQueue }
    })

    if (stoppingTopics.get(topicId) === intent) stoppingTopics.delete(topicId)
    if (activeTopicRuns.get(topicId)?.dispatchId === dispatchId || !dispatchId) {
      activeTopicRuns.delete(topicId)
    }
    topicStallWatch.delete(topicId)
    if (runId) {
      settledRuns.add(runId)
      try { runtime?.markOutboxApplied?.(runId, appliedAt) } catch {}
    }
    emitCollectedEvents(eventsToEmit)
    intent.result = {
      ok: true,
      topic: txOut.updated,
      clearedAutomated: txOut.clearedAutomated,
      queuePaused: txOut.shouldPauseQueue,
      remainingQueueCount: txOut.remainingQueue.length,
    }
    return intent.result
  }

  // Finalize a user stop inside the session serialization lock, re-reading the queue and committing
  // automated-wake cleanup + human-queue pause + topic reset in ONE infinite-code.sqlite transaction.
  function finalizeTopicStopLocked(topicId, intent) {
    const sessionKey = intent?.sessionId || topicId
    return serializeSessionEvent(sessionKey, async () => finalizeTopicStopInLock(topicId, intent))
  }

  async function stopTopicRun(topicId) {
    const topic = db.getTopic(topicId)
    if (!topic) throw new Error(`Topic not found: ${topicId}`)
    const previous = stoppingTopics.get(topicId)
    if (previous?.waiting) throw Object.assign(new Error('话题正在停止，请稍候'), { status: 409 })
    const active = activeTopicRuns.get(topicId)
    const runId = String(active?.runId || topic.activeRunId || '')
    const sessionId = String(active?.sessionId || topic.sessionId || '')
    const intent = { active, runId, sessionId, dispatchId: active?.dispatchId, waiting: true, stopIntent: true }
    stoppingTopics.set(topicId, intent)
    if (sessionId && runtime?.recordStopIntent) {
      try { runtime.recordStopIntent({ runId, sessionId, topicId }) } catch {}
    }
    if (sessionId && runtime) {
      const result = await stopStalledSession(sessionId, { stopIntent: true, topicId, runId })
      intent.waiting = false
      if (!result.ok) {
        const pendingCancel = Boolean(result.pending || runtime.pendingCancellation?.(sessionId))
        const authState = runId ? runtime.getAuthoritativeRunState?.(runId) : null
        const hasPendingOutbox = hasPendingTopicOutbox(topicId, sessionId)
        const runtimeStillRunning = typeof runtime.isRunning === 'function' ? Boolean(runtime.isRunning(sessionId)) : null
        const terminalSeen = Boolean(
          result.stopped
          || result.cancelEffective
          || (authState && (authState.status === 'stopped' || authState.status === 'completed'))
          || (active && activeTopicRuns.get(topicId)?.dispatchId !== active.dispatchId)
          || (active && runtimeStillRunning === false),
        )
        const explicitReject = !pendingCancel && !terminalSeen && !hasPendingOutbox
        if (explicitReject) {
          if (stoppingTopics.get(topicId) === intent) stoppingTopics.delete(topicId)
          try { runtime.clearStopIntent?.({ runId, sessionId }) } catch {}
        } else if (!pendingCancel) {
          // #254: cancel already took effect (or outbox is pending) even though cancel ack threw.
          // Preserve stop intent and attempt atomic pause commit; if DB is still locked, keep outbox pending until retry succeeds.
          try {
            await finalizeTopicStopLocked(topicId, intent)
          } catch (settleErr) {
            if (active && activeTopicRuns.get(topicId)?.dispatchId === active.dispatchId && !runtime.isRunning?.(sessionId)) {
              activeTopicRuns.delete(topicId)
              topicStallWatch.delete(topicId)
            }
            log?.warn?.('[core] stop pause deferred pending DB retry', {
              topicId, runId, error: String(settleErr?.message || settleErr),
            })
            scheduleOutboxRetry()
          }
        }
        throw new Error(result.error || '引擎未确认停止')
      }
    } else {
      intent.waiting = false
    }
    try {
      return await finalizeTopicStopLocked(topicId, intent)
    } catch (err) {
      if (isSqliteLockError(err)) {
        if (active && activeTopicRuns.get(topicId)?.dispatchId === active.dispatchId && !runtime?.isRunning?.(sessionId)) {
          activeTopicRuns.delete(topicId)
          topicStallWatch.delete(topicId)
        }
        log?.warn?.('[core] stopTopicRun pause deferred (database locked)', { topicId, runId, error: String(err?.message || err) })
        scheduleOutboxRetry()
      }
      throw err
    }
  }

  async function resumeTopicQueue(topicId) {
    const topic = db.getTopic(topicId)
    if (!topic) throw new Error(`Topic not found: ${topicId}`)
    if (hasPendingTopicOutbox(topicId)) {
      await flushPendingTopicOutbox({ topicId, drainAfter: false })
      if (hasPendingTopicOutbox(topicId)) {
        throw Object.assign(new Error('话题仍有待同步的回合结算，请稍后再继续发送'), { status: 409 })
      }
    }
    const fresh = db.getTopic(topicId) || topic
    if (stoppingTopics.has(topicId) || fresh.running || fresh.archived) {
      throw Object.assign(new Error('请先等待话题空闲或恢复归档话题'), { status: 409 })
    }
    assertTopicStopConfirmed(fresh)
    const updated = db.updateTopic(fresh.id, { queuePaused: false })
    emit('core.topic.queue.resumed', { topicId: fresh.id, topic: updated })
    const launched = await drainTopicQueue(fresh.id)
    return { ok: true, topic: db.getTopic(fresh.id), launched: Boolean(launched) }
  }

  async function clearTopicQueue(topicId) {
    const topic = db.getTopic(topicId)
    if (!topic) throw new Error(`Topic not found: ${topicId}`)
    const cleared = db.clearTopicQueue(topic.id, { automatedOnly: false })
    for (const item of cleared.removed) finishQueuedWakes(item, 'dropped')
    const updated = db.updateTopic(topic.id, { queuePaused: false })
    emit('core.topic.queue.cleared', { topicId: topic.id, cleared, topic: updated })
    return { ok: true, cleared, topic: updated }
  }

  // ---- Todo lifecycle & build pipeline ----
  async function createTodo({
    projectId,
    topicId = '',
    title,
    spec = '',
    kind = 'code',
    agentId = '',
    reviewerAgentId = '',
    dependsOn = undefined,
    acceptance = [],
    tags = [],
    withPlan = false,
    caller = 'user',
    allowAgentOverride = false,
    overrideReason = '',
  }) {
    const project = projectId ? db.getProject(projectId) : db.getAdhocProject()
    if (!project) throw new Error(`Project not found: ${projectId}`)
    const dispatchCheck = validateChiefAgentDispatch({
      project,
      requestedAgentId: agentId,
      caller,
      allowAgentOverride,
      overrideReason,
    })
    const effectiveAgentId = dispatchCheck.agentId || project.ownerAgentId || ''
    const reviewerCheck = validateChiefReviewerDispatch({
      project,
      requestedReviewerId: reviewerAgentId,
      builderAgentId: effectiveAgentId,
      caller,
    })
    const normalizedKind = normalizeTodoKind(kind, 'code')
    const todo = db.createTodo({
      projectId: project.id,
      topicId,
      title,
      spec,
      kind: normalizedKind,
      agentId: effectiveAgentId,
      reviewerAgentId: reviewerCheck.reviewerAgentId || project.reviewerAgentId || '',
      dependsOn,
      baseBranch: project.defaultBranch || 'main',
      acceptance,
      tags: project.systemKey === 'adhoc'
        ? [...clampTags(tags).filter(tag => tag !== '临时任务').slice(0, MAX_TAGS - 1), '临时任务']
        : tags,
    })
    if (topicId) {
      db.setTodoWatch({ todoId: todo.id, topicId, reason: '创建任务卡自动绑定' })
    }
    emit('core.todo.created', { todo })
    if (dispatchCheck.overrideNote) {
      db.appendTodoTimeline(todo.id, dispatchCheck.overrideNote)
    }
    if (withPlan) {
      db.appendTodoTimeline(todo.id, '标记为先出方案再执行')
    }
    if (isDeployKind(todo.kind) && project.requireHumanForDeploy !== false) {
      try {
        await syncTodoDeliveryCard(todo.id, { trigger: 'deploy_created' })
      } catch (err) {
        log?.warn?.('[core] createTodo deploy delivery card sync skipped', { todoId: todo.id, error: String(err?.message || err) })
      }
    }
    return { todo: db.getTodo(todo.id) }
  }

  async function approveDeploy({ todoId, note = '' }) {
    const todo = db.getTodo(todoId)
    if (!todo) throw new Error(`Todo not found: ${todoId}`)
    const approvedAt = clock()
    const updated = db.updateTodo(todo.id, {
      deployApprovedAt: approvedAt,
      timeline: [...(todo.timeline || []), { at: approvedAt, event: `用户已人工放行部署红线${note ? `：${note}` : ''}` }],
    })
    settleSupersededCardsForTodo(todo.id, { kinds: ['delivery'], via: 'approve_deploy', actor: 'user', onlyDeployPending: true })
    emit('core.todo.deploy.approved', { todo: updated })
    return { ok: true, todo: updated }
  }

  // Scope the session, prompt and workspace diff to this card without changing the shared project.
  function executionProject(todo, { resume = false, create = true } = {}) {
    const project = db.getProject(todo.projectId)
    if (project?.systemKey !== 'adhoc') return project
    try {
      const repoPath = ensureAdhocWorkspace(project.repoPath, todo.number, { create })
      const baseline = readWorkspaceBaseline({ dataDir, todoId: todo.id })
      if (baseline ? baseline.root !== repoPath : resume) {
        ensureWorkspaceBaseline({ dataDir, todoId: todo.id, dir: repoPath, fresh: true })
      }
      return { ...project, repoPath }
    } catch (err) {
      const lastError = '临时任务目录不可用：' + err.message
      db.updateTodo(todo.id, {
        lastError, timeline: [...todo.timeline, { at: clock(), event: lastError }],
      })
      throw Object.assign(new Error(lastError, { cause: err }), { workspaceBlocked: true })
    }
  }

  function assertAdhocAgentUnchanged(todo, agentId) {
    if (agentId === undefined || agentId === todo.agentId || todo.projectId !== db.getAdhocProject().id) return
    throw Object.assign(new Error('临时任务暂不支持改派，请新建任务卡指定新执行者'), {
      code: 'AGENT_DISPATCH_FORBIDDEN', status: 400,
    })
  }

  // Re-read both bindings after preparation. Never recreate a deleted or replaced cwd at launch.
  function assertAdhocLaunch(todo, project) {
    if (project?.systemKey !== 'adhoc') return
    const current = db.getTodo(todo.id)
    const owner = current && db.getProject(current.projectId)
    if (owner?.systemKey !== 'adhoc' || owner.id !== project.id || current.agentId !== todo.agentId) {
      throw new Error('临时任务的执行者或项目已变更，已中止派工')
    }
    validateChiefAgentDispatch({ project: owner, requestedAgentId: current.agentId })
    const dir = ensureAdhocWorkspace(owner.repoPath, current.number, { create: false })
    if (dir !== project.repoPath || dir !== deliverableBaseDir(current, owner)) {
      throw new Error('临时任务目录已变更或不可用，已中止派工')
    }
  }

  async function startBuild({
    todoId,
    agentId,
    configId = '',
    explicitConfig = false,
    withPlan = false,
    fresh = false,
    caller = 'user',
    humanApproved = false,
    extraPrompt = '',
    retryOf = null,
    fromQueue = false,
    restart = false,
    triedConfigIds = [], // configs already tried in the current failover round
    allowAgentOverride = false,
    overrideReason = '',
    // #75: true for kernel-initiated starts (queue drain, failover retry, schedules). Together with caller !== 'user'
    // it decides whether a quota_blocked card may be started.
    auto = false,
  }) {
    if (shuttingDown) return { cancelled: true }
    let todo = db.getTodo(todoId)
    if (!todo) throw new Error(`Todo not found: ${todoId}`)
    assertAdhocAgentUnchanged(todo, agentId)
    const project = executionProject(todo)
    if (!project) throw new Error(`Project not found: ${todo.projectId}`)
    if (pendingCardStop(todo)) return { alreadyRunning: true, todo }
    if (hasPendingTodoOutbox(todo.id)) {
      await flushPendingTodoOutbox({ todoId: todo.id, drainAfter: false })
      todo = db.getTodo(todoId)
      if (!todo) throw new Error(`Todo not found: ${todoId}`)
      if (hasPendingTodoOutbox(todo.id)) {
        throw Object.assign(new Error('该任务卡仍有待同步的终态结算，请稍后再试'), { status: 409 })
      }
    }
    const queuedRow = db.getTodoQueueItem(todo.id)
    if (!queuedRow?.resume && queuedRow?.dispatchId && queuedRow.configId) {
      const replace = !auto && agentId && configId && validAssignment(agentId, configId)
      if (!replace) {
        const error = holdInvalidAssignment(todo, queuedRow)
        if (error) throw Object.assign(new Error(error), { status: 409 })
        // Only the queue drain may consume or rewrite this prepared dispatch.
        if (!fromQueue && queuedRow.status === 'queued') return { queued: true, todo, queueItem: queuedRow }
        agentId = todo.agentId
        configId = queuedRow.configId
      }
      explicitConfig = true
    }

    // Enforce project-dedicated Agent ownership before any queue/slot admission write.
    const dispatchCheck = validateChiefAgentDispatch({
      project,
      requestedAgentId: project.systemKey === 'adhoc' ? todo.agentId : agentId,
      caller,
      allowAgentOverride,
      overrideReason,
    })
    const resolvedAgentId = dispatchCheck.agentId
    if (project.systemKey === 'adhoc') assertAdhocAgentUnchanged(todo, resolvedAgentId)
    // If Chief omitted agent_id on an existing card, still block hard-forbidden residual assignees
    // (chief / reviewer / another project's dedicated owner) while preserving valid same-project overrides.
    if (caller === 'chief' && !resolvedAgentId && todo.agentId) {
      validateChiefAgentDispatch({
        project,
        requestedAgentId: todo.agentId,
        caller: 'chief',
        enforceOwnership: false,
      })
    }
    const overrideTimeline = dispatchCheck.overrideNote
      ? [{ at: clock(), event: dispatchCheck.overrideNote }]
      : []

    // Deploy redline: deploy cards default to gateOwner=human unless project explicitly disables requireHumanForDeploy.
    // Applies uniformly regardless of `withPlan` to prevent plan-mode bypass.
    const redline = assertDeployRedline(todo, project, { caller, humanApproved })
    const deployApprovedAt = redline.approvedAt

    const settings = db.getSettings()
    const maxConcurrent = Math.max(1, Number(settings.maxConcurrentBuilds || 2))

    if (cancellingTodos.has(todo.id) || activeBuilds.has(todo.id) || reservingBuilds.has(todo.id) || activeGates.has(todo.id)) {
      return { alreadyRunning: true, todo }
    }

    // Check before any dependency/quota/capacity branch can rewrite a live review or merge to queued.
    if (activeReviews.has(todo.id) || reservingReviews.has(todo.id) || inFlightMerges.has(todo.id)
        || (todo.phase !== 'building' && !canTransition(todo.phase, 'START_BUILD'))) {
      throw Object.assign(new Error(`任务处于 ${todo.phase}，请等待审查或合入结束后再启动构建`), { status: 409 })
    }

    todo = enforceQuotaBlock(todo, { automatic: Boolean(auto) || caller !== 'user' })

    // #53: a queued resume for this card is superseded by this explicit start; its text goes to the timeline,
    // never into the prompt. Instructions waiting on a start row ride along with this start.
    if (auto && queuedRow?.status === 'held' && !restart) {
      throw Object.assign(new Error('上轮构建未正常完成，已保留原任务要求，等待明确重试'), { status: 409 })
    }
    if (queuedRow && !queuedRow.resume) withPlan ||= queuedRow.withPlan
    if (retryOf) extraPrompt = retryInstructions(retryOf, queuedRow)
    const supersededLine = queuedRow?.resume && !retryOf && !fromQueue ? [{ at: Date.now(), event: supersededResumeEvent(queuedRow, '被本次启动取代') }] : []

    // Block admission when upstream dependsOn cards are not yet `done`; park cleanly in todo_queue for auto-unlock.
    const unmetDeps = db.getUnmetDependencies(todo)
    if (unmetDeps.length > 0) {
      const depLabel = unmetDeps.map(d => `#${d.number} (${d.phase})`).join('、')
      const nextPhase = todo.phase === 'queued'
        ? 'queued'
        : (canTransition(todo.phase, 'ENQUEUE') ? transitionPhase(todo.phase, 'ENQUEUE') : 'queued')
      const queuedTodo = db.updateTodo(todo.id, {
        phase: nextPhase,
        ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
        ...(redline.newlyApproved ? { deployApprovedAt } : {}),
        timeline: [
          ...(todo.timeline || []),
          ...(redline.newlyApproved ? [{ at: deployApprovedAt, event: '用户已人工放行部署红线' }] : []),
          ...overrideTimeline,
          ...supersededLine,
          { at: Date.now(), event: `等待前置任务完成（${depLabel}），已入队待解锁` },
        ],
      })
      const queueItem = db.enqueueTodoBuild({ todoId: todo.id, projectId: project.id, configId, withPlan, fresh })
      if (extraPrompt) db.appendTodoQueueStartNote(todo.id, extraPrompt)
      emit('core.todo.queued', { todo: queuedTodo, queueItem, waitingOnDeps: true, blockedBy: unmetDeps })
      return { queued: true, waitingOnDeps: true, blockedBy: unmetDeps, todo: queuedTodo, queueItem: db.getTodoQueueItem(todo.id) || queueItem }
    }

    // #75 quota gate: every model config of the builder is in quota cooldown → do not start (it would only hit
    // the same wall). The card waits in todo_queue as a start row with its original intent; the extra prompt rides
    // along as a start note. It leaves the queue when the pause is lifted (继续 / cooldown expiry / probe).
    const quotaPause = quotaPauseForTodo(todo, resolvedAgentId)
    if (quotaPause) {
      const pausedPhase = todo.phase === 'queued'
        ? 'queued'
        : (canTransition(todo.phase, 'ENQUEUE') ? transitionPhase(todo.phase, 'ENQUEUE') : 'queued')
      db.updateTodo(todo.id, {
        phase: pausedPhase,
        ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
        ...(redline.newlyApproved ? { deployApprovedAt } : {}),
        timeline: [
          ...(todo.timeline || []),
          ...(redline.newlyApproved ? [{ at: deployApprovedAt, event: '用户已人工放行部署红线' }] : []),
          ...overrideTimeline,
          ...supersededLine,
        ],
      })
      const queueItem = db.enqueueTodoBuild({ todoId: todo.id, projectId: project.id, configId, withPlan, fresh })
      if (extraPrompt) db.appendTodoQueueStartNote(todo.id, extraPrompt)
      notePausedOnCard(todo.id, quotaPause, builderAgentForTodo(todo, resolvedAgentId))
      const pausedTodo = db.getTodo(todo.id)
      emit('core.todo.queued', { todo: pausedTodo, queueItem, quotaPaused: true })
      return { queued: true, quotaPaused: true, pause: quotaPauseView(quotaPause), todo: pausedTodo, queueItem: db.getTodoQueueItem(todo.id) }
    }

    if (occupiedBuildSlots() >= maxConcurrent) {
      const nextPhase = todo.phase === 'queued'
        ? 'queued'
        : (canTransition(todo.phase, 'ENQUEUE') ? transitionPhase(todo.phase, 'ENQUEUE') : 'queued')
      const queuedTodo = db.updateTodo(todo.id, {
        phase: nextPhase,
        ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
        ...(redline.newlyApproved ? { deployApprovedAt } : {}),
        timeline: [
          ...(todo.timeline || []),
          ...(redline.newlyApproved ? [{ at: deployApprovedAt, event: '用户已人工放行部署红线' }] : []),
          ...overrideTimeline,
          ...supersededLine,
          { at: Date.now(), event: `已达并发上限 (${maxConcurrent})，进入构建队列` },
        ],
      })
      const queueItem = db.enqueueTodoBuild({
        todoId: todo.id,
        projectId: project.id,
        configId,
        withPlan,
        fresh,
      })
      if (extraPrompt) db.appendTodoQueueStartNote(todo.id, extraPrompt)
      const finalQueueItem = db.getTodoQueueItem(todo.id) || queueItem
      emit('core.todo.queued', { todo: queuedTodo, queueItem: finalQueueItem })
      return { queued: true, todo: queuedTodo, queueItem: finalQueueItem }
    }

    const rt = ensureRuntimeAvailable()
    const builder = builderAgentForTodo(todo, resolvedAgentId, project)
    if (!builder) throw new Error('未找到可用的开发主程 Agent')

    // Reserve build slot synchronously before the first await to close the admission TOCTOU gap.
    reservingBuilds.add(todo.id)
    const preparation = beginPreparation(todo.id, 'build', (fromQueue && !queuedRow?.resume && queuedRow?.dispatchId) || nextDispatchId())
    let movedToBuilding = false
    let preparingAdhoc = false
    try {
    const cooldowns = db.listCooldownsForAgent(builder.id)
    const pick = pickStartConfig({
      agent: builder,
      preferredConfigId: configId || todo.activeConfigId || '',
      explicit: Boolean(explicitConfig && configId),
      cooldowns,
      quotaSnapshots: db.listQuotaProviders(),
      nowMs: clock(),
    })
    const pickNote = describeStartPick(pick, agentCooldownMs(builder))
    const buildStartPick = (pick.reason || pick.quota) ? summarizeStartPick(pick, pickNote) : null

    // Direct and queued starts have the same durable owner before the first await.
    // The row stays non-dispatchable through workspace setup and context collection.
    todo = db.prepareTodoBuild({
      todoId: todo.id, projectId: project.id, withPlan, fresh, configId: pick.config.id,
      dispatchId: preparation.dispatchId,
      startNotes: [extraPrompt, ...(queuedRow?.startNotes || [])].filter(Boolean),
    }, {
      agentId: builder.id,
      ...(deployApprovedAt ? { deployApprovedAt } : {}),
      timeline: [
        ...(todo.timeline || []),
        ...(deployApprovedAt && !todo.deployApprovedAt ? [{ at: deployApprovedAt, event: '用户已人工放行部署红线' }] : []),
        ...overrideTimeline,
        ...(pickNote ? [{
          at: clock(),
          event: pickNote,
          kind: 'routing.pick',
          routingReason: pick.reason,
          selectedConfigId: pick.config.id,
          preferredConfigId: pick.preferred.id,
          ...(pick.quota ? { quotaProviderId: pick.quota.providerId, quotaResetAt: pick.quota.resetAt } : {}),
        }] : []),
        ...supersededLine,
      ],
    })

    // Ensure isolated worktree for code tasks with a git repo
    let worktreePath = todo.worktreePath
    let branchName = todo.branchName
    let baseBranch = todo.baseBranch || project.defaultBranch || 'main'
    let baseSha = todo.baseSha
    let buildBaseDrift = null
    // #60 type guard: a workspace project never gets a worktree or branch, even if its folder contains .git.
    const workspaceProject = isWorkspaceProject(project)
    if (workspaceProject) {
      worktreePath = ''
      branchName = ''
      baseSha = ''
      ensureWorkspaceDir(project.repoPath)
      ensureWorkspaceBaseline({ dataDir, todoId: todo.id, dir: project.repoPath, fresh: Boolean(fresh) })
    } else if (isCodeKind(todo.kind) && project.repoPath) {
      const repoInfo = await inspectRepo(project.repoPath)
      if (shuttingDown) return { cancelled: true }
      if (preparation.cancelled) return { cancelled: true, todo: db.getTodo(todo.id) }
      if (repoInfo.isGitRepo) {
        baseBranch = project.defaultBranch || repoInfo.defaultBranch || 'main'
        const shortId = todo.id.slice(-4)
        branchName = branchName || `infinite-code/${project.id}-${todo.number}`
        worktreePath = worktreePath || join(worktreesRoot, `${project.id}-${todo.number}-${shortId}`)
        const wt = await ensureWorktree({
          repoPath: repoInfo.repoPath,
          worktreePath,
          branchName,
          baseBranch,
        })
        if (disposed) return { cancelled: true }
        worktreePath = wt.worktreePath
        baseSha = baseSha || wt.baseSha
        buildBaseDrift = await readTodoBaseDrift({ worktreePath, baseBranch, baseSha }, project)
        if (shuttingDown) return { cancelled: true }
      }
    }

    const engine = resolveRuntimeEngine(pick.config.harness)
    if (harnessUpdater.isUpdating(engine)) {
      throw Object.assign(new Error(`引擎 ${engine} 正在更新中，请等待更新完成后再试`), { status: 409, code: 'HARNESS_UPDATE_IN_PROGRESS' })
    }
    if (preparation.cancelled) {
      // The worktree may have just been created. Keep the path for the waiting cancellation.
      if (worktreePath) db.updateTodo(todo.id, { worktreePath, branchName, baseBranch, baseSha })
      return { cancelled: true, todo: db.getTodo(todo.id) }
    }
    preparingAdhoc = project.systemKey === 'adhoc'
    const selfServeCtx = await collectSelfServeContext({ dataDir, db, log, todo, project, worktreePath })
    if (shuttingDown) return { cancelled: true }
    if (preparation.cancelled) return { cancelled: true, todo: db.getTodo(todo.id) }
    assertAdhocLaunch(todo, project)
    preparingAdhoc = false
    const prepared = db.getTodoQueueItem(todo.id)
    if (prepared?.dispatchId !== preparation.dispatchId) return { cancelled: true, todo: db.getTodo(todo.id) }
    // Git and context preparation yielded. Recheck the current owner before replacing any session.
    todo = db.getTodo(todo.id)
    assertStopConfirmed(todo)
    const prevSessionId = todo.sessionId
    const readOnly = isReadOnlyAgent(builder, pick.config, 'builder')
    let sessionId = fresh ? '' : todo.sessionId
    if (sessionId) {
      const existing = rt.getSession?.(sessionId)
      if (!existing || existing.agent !== engine
        || !sameSessionProfile(rt, sessionId, engine, pick.config)
        || sessionReadOnly(rt, sessionId) !== readOnly
        || (project.systemKey === 'adhoc' && existing.cwd !== project.repoPath)) sessionId = ''
    }
    if (!sessionId) {
      const created = rt.createSession({
        title: `Build #${todo.number}: ${todo.title}`,
        agent: engine,
        cwd: worktreePath || project.repoPath || workspaceDir,
        modelConfig: pick.config,
        role: 'builder',
        ...(readOnly ? { readOnly: true } : {}),
      })
      sessionId = created.id
    } else {
      rt.setSessionModelConfig?.(sessionId, pick.config)
    }

    const eventType = todo.phase === 'failed'
      ? (fresh ? 'RETRY_FRESH' : 'RETRY_CONTINUE')
      : (todo.phase === 'confirm' ? 'START_BUILD' : 'START_BUILD')
    const nextPhase = todo.phase === 'building'
      ? 'building'
      : transitionPhase(todo.phase, eventType)

    const memoryToken = db.issueMemoryToken({
      todoId: todo.id,
      topicId: todo.topicId,
      projectId: project.id,
      agentId: builder.id,
    })

    const timeline = [...(todo.timeline || [])]
    timeline.push({ at: Date.now(), event: `启动构建：${builder.name} / ${formatConfigLabel(pick.config, pick.index)}` })
    if (buildBaseDrift?.notice) timeline.push({ at: Date.now(), event: buildBaseDrift.notice })

    const latestBeforeBuild = db.getTodo(todo.id)
    const staleBuildSids = new Set([
      prevSessionId,
      latestBeforeBuild?.sessionId,
      activeBuilds.get(todo.id)?.sessionId,
    ].filter(sid => sid && sid !== sessionId))
    const updated = db.updateTodo(todo.id, {
      phase: nextPhase,
      agentId: builder.id,
      activeConfigId: pick.config.id,
      modelState: initialModelState(pick.config),
      ...(deployApprovedAt ? { deployApprovedAt } : {}),
      ...(fresh ? { uiConfirmedAt: 0, uiConfirmedSha: '' } : {}),
      unreviewedMergeAskSha: '',
      sessionId,
      worktreePath,
      branchName,
      baseBranch,
      baseSha,
      lastError: '',
      ...(!restart && !retryOf && (fresh || todo.phase === 'todo' || todo.phase === 'queued' || todo.phase === 'review')
        ? { progress: '', progressUpdatedAt: 0 }
        : {}),
      question: null,
      timeline,
    })
    movedToBuilding = true
    for (const staleSid of staleBuildSids) {
      if (activeBuilds.get(todo.id)?.sessionId === staleSid) {
        activeBuilds.delete(todo.id)
        forgetStall(todo.id)
      }
      retireCardSession(staleSid, rt)
    }

    const { skills: worktreeSkills } = listWorktreeSkills(worktreePath || project.repoPath || '')
    const startNotes = prepared.startNotes.slice(extraPrompt ? 1 : 0)
    const restartNotice = restart
      ? '[自动续跑] 上一轮运行被内核重启中断。请先检查工作树当前状态（已有改动、提交与测试结果），在此基础上继续完成任务；不要从头重做。'
      : ''
    const instructions = [restartNotice, extraPrompt, followUpsText(startNotes)].filter(Boolean).join('\n\n')
    const prompt = buildWorkerPrompt({
      todo: updated,
      project,
      agent: builder,
      memoryHome: collectRelevantMemories({ projectId: project.id, agentId: builder.id, purpose: 'build', todoId: todo.id }),
      documentIndex: collectRelevantDocuments({ projectId: project.id, topicId: todo.topicId, todoId: todo.id, purpose: 'build' }),
      skills: worktreeSkills, ...selfServeCtx, // #66: globalSkills + tools + selfServe
      memoryToken,
      withPlan,
      baseDrift: buildBaseDrift,
    }) + (instructions ? `\n\n${instructions}` : '')

    assertAdhocLaunch(todo, project)
    parkedRuns.delete(todo.id) // #52: a new run ends any deliverable wait
    const buildTriedConfigs = mergeTriedConfigIds(triedConfigIds, pick.config.id)
    const buildInstructions = prepared.startNotes.join('\n\n')
    const runResult = rt.run(sessionId, prompt, {
      modelConfig: pick.config,
      memoryIncluded: true,
      settlement: {
        stage: 'build',
        todoId: todo.id,
        agentId: builder.id,
        configId: pick.config.id,
        dispatchId: preparation.dispatchId,
        withPlan: Boolean(withPlan),
        triedConfigIds: buildTriedConfigs,
        instructions: buildInstructions,
      },
    })
    const runId = String(runResult?.run_id || '')
    acceptBuild(todo.id, {
      runId,
      sessionId,
      agentId: builder.id,
      configId: pick.config.id,
      triedConfigIds: buildTriedConfigs,
      withPlan: Boolean(withPlan),
      // Save only the inputs. Repeated restarts must not accumulate restart notices or nested headings.
      instructions: buildInstructions,
      dispatchId: preparation.dispatchId,
    })
    movedToBuilding = false
    emit('core.todo.build.started', {
      todo: updated,
      sessionId,
      runId,
      configId: pick.config.id,
      ...(buildBaseDrift?.available ? { baseDrift: buildBaseDrift } : {}),
      ...(buildStartPick ? { startPick: buildStartPick } : {}),
    })
    return {
      queued: false,
      todo: updated,
      sessionId,
      runId,
      configId: pick.config.id,
      ...(buildBaseDrift?.available ? { baseDrift: buildBaseDrift } : {}),
      ...(buildStartPick ? { startPick: buildStartPick } : {}),
    }
    } catch (err) {
      if (shuttingDown) return { cancelled: true }
      const pending = db.getTodoQueueItem(todo.id)
      if (pending?.dispatchId === preparation.dispatchId && pending.status === 'preparing') {
        if (queuedRow?.status === 'held') db.enqueueTodoBuild({ ...pending, status: 'held' })
        else db.removeTodoFromQueue(todo.id)
      }
      if ((movedToBuilding || preparingAdhoc) && !activeBuilds.has(todo.id)) {
        const cur = db.getTodo(todo.id)
        if (cur && cur.phase === (preparingAdhoc ? todo.phase : 'building')) {
          const msg = clampText(String(err?.message || err), MAX_LAST_ERROR_CHARS)
          const rolled = db.updateTodo(todo.id, {
            phase: canTransition(cur.phase, 'BUILD_FAILED') ? transitionPhase(cur.phase, 'BUILD_FAILED') : 'failed',
            lastError: msg,
            timeline: [...(cur.timeline || []), { at: Date.now(), event: `启动构建异常中止，已立即回滚为 failed：${msg}` }],
          })
          emit('core.todo.build.failed', { todo: rolled, error: msg, errorCode: err?.code })
        }
      }
      throw err
    } finally {
      reservingBuilds.delete(todo.id)
      preparation.finish()
    }
  }

  // #53 build admission. Every path that starts a build run goes through the same cap:
  // the card already holding a slot continues in place; a free slot admits; otherwise the card is queued.
  function maxConcurrentBuilds() {
    return Math.max(1, Number(db.getSettings().maxConcurrentBuilds || 2))
  }

  // A card that is reserving, building, settling, running a gate/review, or merging never receives a
  // second concurrent rt.run() (which would clobber activeBuilds.runId and hide a stale run in session-runtime's queue).
  function hasBuildSlot(todoId) {
    if (
      cancellingTodos.has(todoId)
      || reservingBuilds.has(todoId)
      || activeBuilds.has(todoId)
      || settlingRuns.has(todoId)
      || activeGates.has(todoId)
      || activeReviews.has(todoId)
      || reservingReviews.has(todoId)
      || inFlightMerges.has(todoId)
      || todoOutboxInFlight.has(todoId)
      || hasPendingTodoOutbox(todoId)
    ) return false
    const todo = db.getTodo(todoId)
    if (todo && db.getUnmetDependencies(todo).length > 0) return false
    // #75: a card whose builder agent is quota-paused is never admitted; the resume is queued (queueResume) and
    // replayed after the pause is lifted.
    if (quotaPauseForTodo(todo)) return false
    return occupiedBuildSlots() < maxConcurrentBuilds() && !db.getTodoQueueItem(todoId)
  }

  // ── #75 quota gate ──────────────────────────────────────────────────────────────────────────────────────────
  // Pause unit = one agent (its builds). Different agents may sit on different providers, so one exhausted
  // account must not stop the others. The gate is derived from config_cooldowns (quotaGateStatus) and mirrored in
  // the quota_pauses ledger so the pause has a visible start, reason, ETA and an audited end.
  function builderAgentForTodo(todo, agentId = '', project = null) {
    if (!todo) return null
    const proj = project || db.getProject(todo.projectId)
    if (proj?.systemKey === 'adhoc') return db.getAgent(todo.agentId)
    return pickAgentByRole(agentId || todo.agentId || proj?.ownerAgentId || '', 'builder')
  }

  function queuedTodosForAgent(agentId) {
    const out = []
    for (const row of db.listTodoQueue()) {
      const t = db.getTodo(row.todoId)
      if (t && builderAgentForTodo(t)?.id === agentId) out.push(t)
    }
    return out
  }

  function quotaPauseEvent(pause, agent) {
    const eta = pause.untilMs ? `预计 ${formatShanghaiTime(pause.untilMs)}（北京时间）冷却到期自动恢复` : '冷却到期后自动恢复'
    return `额度耗尽，暂停派发（等待恢复）：${agent?.name || pause.agentId} 的 ${pause.configCount || 0} 个模型配置都处于额度冷却，${eta}；可在工作台横幅点「继续」立即恢复`
  }

  // One timeline line per card per pause episode (re-gating the same card does not spam its timeline).
  function notePausedOnCard(todoId, pause, agent) {
    const cur = db.getTodo(todoId)
    if (!cur) return
    if ((cur.timeline || []).some(e => e && e.kind === 'quota.paused' && e.pauseId === pause.id)) return
    db.appendTodoTimeline(todoId, quotaPauseEvent(pause, agent), { kind: 'quota.paused', pauseId: pause.id })
  }

  function noteResumedOnCards(agentId, event) {
    for (const t of queuedTodosForAgent(agentId)) db.appendTodoTimeline(t.id, event, { kind: 'quota.resumed' })
  }

  // Re-evaluate the gate of one agent and keep the ledger in step: open (or refresh) a pause when every config is
  // in quota cooldown; close the active pause with resumed_by=cooldown_expired when the gate opened by itself.
  function syncQuotaPause(agent, now = clock(), eventsToEmit = null) {
    if (!agent) return null
    const status = quotaGateStatus({ agent, cooldowns: db.listCooldownsForAgent(agent.id), nowMs: now })
    if (status.paused) {
      const { pause, opened } = db.openQuotaPause({
        agentId: agent.id,
        reason: status.reason,
        untilMs: status.untilMs,
        configCount: status.configCount,
        pausedAt: now,
      })
      if (opened) {
        log?.warn?.('[core] quota gate: agent paused', { agentId: agent.id, configs: status.configCount, untilMs: status.untilMs })
        if (eventsToEmit) eventsToEmit.push({ type: 'core.quota.paused', payload: { pause, agentId: agent.id } })
        else emit('core.quota.paused', { pause, agentId: agent.id })
      }
      return pause
    }
    if (db.getActiveQuotaPause(agent.id)) {
      const closed = db.closeQuotaPause(agent.id, { by: 'cooldown_expired', note: '额度冷却期已到，闸门自动打开', at: now })
      noteResumedOnCards(agent.id, '额度冷却期已到，暂停解除，恢复派发')
      if (eventsToEmit) eventsToEmit.push({ type: 'core.quota.resumed', payload: { pause: closed, agentId: agent.id, by: 'cooldown_expired' } })
      else emit('core.quota.resumed', { pause: closed, agentId: agent.id, by: 'cooldown_expired' })
    }
    return null
  }

  function quotaPauseForTodo(todo, agentId = '') {
    if (!todo || activeBuilds.has(todo.id)) return null
    return syncQuotaPause(builderAgentForTodo(todo, agentId))
  }

  // Which failures count against a card's quota guard, and which ones may pause the agent. Quota = R13 or the
  // failover classifier's quota_spent; rate limit = R14. Only quota (not rate limit) feeds the pause.
  function quotaFailureKind(failure, cls) {
    if (failure?.code === 'provider_quota_exceeded' || cls?.category === QUOTA_COOLDOWN_CATEGORY) return 'quota'
    if (failure?.code === 'provider_rate_limited') return 'rate'
    return ''
  }

  // Count one quota-class failure on the card; at the limit the card is marked quota_blocked and no automatic
  // path re-dispatches it until the user restarts it by hand.
  function countQuotaFailure(todoId, kind, errText, eventsToEmit = null) {
    const cur = db.getTodo(todoId)
    if (!cur || !kind) return { count: 0, limit: 0, reached: false }
    const limit = db.getSettings().quotaFailLimit
    const count = Number(cur.quotaFailCount || 0) + 1
    const reached = count >= limit
    const label = kind === 'quota' ? '额度耗尽' : '限流'
    db.updateTodo(todoId, {
      quotaFailCount: count,
      ...(reached ? { quotaBlockedAt: clock() } : {}),
      timeline: [
        ...(cur.timeline || []),
        {
          at: clock(),
          event: reached
            ? `额度类失败（${label}）已达上限 ${count}/${limit} 次，标记 quota_blocked：不再自动重派，需用户手动重跑（${clampText(errText, 160)}）`
            : `额度类失败（${label}）第 ${count}/${limit} 次`,
          kind: reached ? 'quota.blocked' : 'quota.failure',
        },
      ],
    })
    if (reached) {
      if (eventsToEmit) eventsToEmit.push({ type: 'core.todo.quota.blocked', payload: { todoId, count, limit } })
      else emit('core.todo.quota.blocked', { todoId, count, limit })
    }
    return { count, limit, reached }
  }

  // Automatic callers (queue drain, failover retry, schedules, the Chief over MCP) may not re-dispatch a
  // quota_blocked card. A user start lifts the mark and resets the counter.
  function enforceQuotaBlock(todo, { automatic }) {
    if (!todo?.quotaBlockedAt) return todo
    if (automatic) {
      throw Object.assign(
        new Error(`#${todo.number} 已因额度类失败达到上限被标记 quota_blocked，不再自动重派；请用户确认额度后在卡片上手动重跑`),
        { code: 'QUOTA_BLOCKED', status: 409 },
      )
    }
    return db.updateTodo(todo.id, {
      quotaBlockedAt: 0,
      quotaFailCount: 0,
      timeline: [...(todo.timeline || []), { at: clock(), event: '用户手动重跑：已解除 quota_blocked 标记并清零额度失败计数', kind: 'quota.unblocked' }],
    })
  }

  function quotaPauseView(pause) {
    const agent = db.getAgent(pause.agentId)
    return {
      ...pause,
      agentName: agent?.name || pause.agentId,
      queuedCount: pause.resumedAt ? 0 : queuedTodosForAgent(pause.agentId).length,
    }
  }

  // Read-only view for get-state / get-diagnostics. A pause whose cooldowns already ran out is not shown; the
  // ledger row is closed (and the queue drained) by tickQuotaGate or the next dispatch attempt, never by a read.
  function quotaGateSnapshot(now = clock()) {
    const active = []
    for (const p of db.listActiveQuotaPauses()) {
      const agent = db.getAgent(p.agentId)
      if (!agent) continue
      if (!quotaGateStatus({ agent, cooldowns: db.listCooldownsForAgent(agent.id), nowMs: now }).paused) continue
      active.push(quotaPauseView(p))
    }
    return active
  }

  function releaseCooldownOnSuccess(agentId, configId = '', eventsToEmit = null) {
    if (!agentId) return
    const agent = db.getAgent(agentId)
    if (!agent) return
    const existing = db.listCooldownsForAgent(agent.id)
    if (!existing.length) return
    const hit = configId ? existing.find(cd => cd.configId === configId) : existing[0]
    if (!hit) return
    const remaining = db.clearConfigCooldowns(agent.id, configId || '')
    if (db.getActiveQuotaPause(agent.id) && !quotaGateStatus({ agent, cooldowns: remaining, nowMs: clock() }).paused) {
      const closed = db.closeQuotaPause(agent.id, { by: 'success', note: '配置运行成功，自动清除冷却并解除额度暂停' })
      noteResumedOnCards(agent.id, `${agent.name} 配置运行成功，自动解除额度暂停并恢复派发`)
      const payload = { pause: closed, agentId: agent.id, by: 'success' }
      if (eventsToEmit) {
        eventsToEmit.push({ type: 'core.quota.resumed', payload, afterCommit: () => lastQuotaProbeAt.delete(agent.id) })
      } else {
        lastQuotaProbeAt.delete(agent.id)
        emit('core.quota.resumed', payload)
      }
    }
  }

  async function releaseAgentCooldown({ agentId, configId = '', by = 'user' } = {}) {
    const id = String(agentId || '')
    const cooldowns = db.clearConfigCooldowns(id, configId || '')
    const agent = db.getAgent(id)
    let pauseClosed = null
    let started = 0
    if (agent && db.getActiveQuotaPause(agent.id) && !quotaGateStatus({ agent, cooldowns, nowMs: clock() }).paused) {
      const actorNote = by === 'chief' ? '大总管调用 release_agent_cooldown 解除冷却' : '用户在 Agent 设置中清除冷却'
      pauseClosed = db.closeQuotaPause(agent.id, { by, note: actorNote })
      noteResumedOnCards(agent.id, `${by === 'chief' ? '大总管' : '用户'}清除了 ${agent.name} 的模型冷却，暂停解除，恢复派发`)
      lastQuotaProbeAt.delete(agent.id)
      emit('core.quota.resumed', { pause: pauseClosed, agentId: agent.id, by })
      const drained = await drainTodoQueue()
      started = drained.length
    }
    return { agentId: id, cooldowns, pauseClosed, started }
  }

  // Manual 继续 (user only): clear the agent's quota cooldowns, close the pause, drain the queue right away.
  async function resumeQuotaPause({ agentId = '', note = '' } = {}) {
    const targets = agentId ? [String(agentId)] : db.listActiveQuotaPauses().map(p => p.agentId)
    const resumed = []
    for (const id of [...new Set(targets)]) {
      const agent = db.getAgent(id)
      if (!agent) continue
      const before = db.listCooldownsForAgent(id).filter(cd => cd.category === QUOTA_COOLDOWN_CATEGORY).length
      db.clearQuotaCooldowns(id)
      const why = note ? `；备注：${clampText(String(note), 200)}` : ''
      const closed = db.closeQuotaPause(id, { by: 'user', note: `用户手动继续：清除 ${before} 条额度冷却${why}` })
      noteResumedOnCards(id, `用户手动继续：已清除 ${agent.name} 的 ${before} 条额度冷却并解除暂停，恢复派发`)
      lastQuotaProbeAt.delete(id)
      emit('core.quota.resumed', { pause: closed, agentId: id, by: 'user' })
      resumed.push({ agentId: id, agentName: agent.name, clearedCooldowns: before, pause: closed })
    }
    const started = await drainTodoQueue()
    return { resumed, started: started.length }
  }

  function sanitizeQuotaProviderForUi(row) {
    if (!row || typeof row !== 'object') return row
    // The stored value may contain request headers without an API key.
    return {
      ...row,
      apiKey: '',
      ...quotaCredentialFlags(row.apiKey),
    }
  }

  function ensureStoredQuotaProviders() {
    const existing = db.listQuotaProviders()
    if (existing.length > 0) return existing
    for (const def of DEFAULT_QUOTA_PROVIDERS) {
      db.saveQuotaProvider(def)
    }
    return db.listQuotaProviders()
  }

  // Default automatic probe for quota-gate auto-resume. Never treats credential-only (`status === 'ready'`)
  // as recovered: requires real vendor balance/window verification (`status === 'ok'`, not exhausted,
  // with concrete balance or positive remaining window).
  async function defaultQuotaProbe({ agent }) {
    // Select defaults before matching, so an unrelated configured provider still takes precedence.
    const stored = db.listQuotaProviders()
    const providers = automaticQuotaProviders(stored)
    const matchedProviders = matchQuotaProvidersForAgent(agent, providers)
    if (!matchedProviders.length) {
      const harnesses = [...new Set(normalizeModelConfigs(agent?.modelConfigs, agent || {}).map(c => c.harness))]
      return { recovered: false, detail: `没有与 ${harnesses.join('/')} 对应的额度监控源` }
    }
    const probes = await probeAllQuotaProviders(matchedProviders, quotaProbeOptions())
    const isVerifiedHealthy = p => {
      if (!p || p.status !== 'ok') return false
      if (p.exhausted === true || p.pace?.status === 'exhausted') return false
      const hasBalance = Boolean(String(p.balance || '').trim())
      const wins = Array.isArray(p.windows) ? p.windows : []
      const hasWindow = wins.length > 0
      if (!hasBalance && !hasWindow) return false
      return true
    }
    const unverified = probes.filter(p => !isVerifiedHealthy(p))
    const detail = probes.map(p => {
      const tag = p.status === 'ready'
        ? '仅凭据探活(未读到真实余额)'
        : (p.exhausted ? 'exhausted' : (p.balance || p.status))
      return `${p.label || p.provider}:${tag}`
    }).join('，')
    return {
      recovered: unverified.length === 0,
      detail,
    }
  }

  async function tickQuotaGate(now = clock()) {
    if (shuttingDown) return { checked: 0, expired: [], probed: [], resumed: [] }
    if (quotaTickInFlight) {
      quotaTickAgain = true
      return { checked: 0, expired: [], probed: [], resumed: [], coalesced: true }
    }
    quotaTickInFlight = true
    try {
      return await runQuotaGateTick(now)
    } finally {
      quotaTickInFlight = false
      if (quotaTickAgain && !shuttingDown) {
        quotaTickAgain = false
        void tickQuotaGate(clock()).catch(() => {})
      }
    }
  }

  async function runQuotaGateTick(now = clock()) {
    if (shuttingDown) return { checked: 0, expired: [], probed: [], resumed: [] }
    const expired = []
    const probed = []
    const resumed = []
    const settings = db.getSettings()
    const pauses = db.listActiveQuotaPauses()
    for (const p of pauses) {
      const agent = db.getAgent(p.agentId)
      if (!agent) { db.closeQuotaPause(p.agentId, { by: 'agent_deleted', note: 'Agent 已删除', at: now }); continue }
      if (!syncQuotaPause(agent, now)) { expired.push(agent.id); continue }
      if (!settings.quotaAutoResume) continue
      const last = lastQuotaProbeAt.get(agent.id) || p.pausedAt
      if (now - last < settings.quotaProbeIntervalMs) continue
      lastQuotaProbeAt.set(agent.id, now)
      let res
      try {
        res = await (typeof quotaProbe === 'function' ? quotaProbe : defaultQuotaProbe)({ agent, pause: p })
      } catch (err) {
        res = { recovered: false, detail: `探测失败：${String(err?.message || err)}` }
      }
      if (shuttingDown) break
      probed.push({ agentId: agent.id, recovered: Boolean(res?.recovered), detail: String(res?.detail || '') })
      if (!res?.recovered) continue
      const before = db.listCooldownsForAgent(agent.id).filter(cd => cd.category === QUOTA_COOLDOWN_CATEGORY).length
      db.clearQuotaCooldowns(agent.id)
      const closed = db.closeQuotaPause(agent.id, { by: 'auto_probe', note: `额度探测显示已恢复（${clampText(String(res.detail || ''), 300)}），清除 ${before} 条额度冷却`, at: now })
      noteResumedOnCards(agent.id, `额度探测显示已恢复，自动解除暂停（${clampText(String(res.detail || ''), 160)}）`)
      emit('core.quota.resumed', { pause: closed, agentId: agent.id, by: 'auto_probe' })
      resumed.push(agent.id)
    }
    if (expired.length || resumed.length) await drainTodoQueue()
    return { checked: pauses.length, expired, probed, resumed }
  }

  // Resumes of in-flight cards (confirm / answer / rework / chat / review rework) rank ahead of fresh starts
  // (priority 0); FIFO among equals. A card that already used resources finishes before new work begins.
  const RESUME_QUEUE_PRIORITY = 1

  function queuedInstructionText(item) {
    const resume = item?.resume || {}
    return [resume.prompt, followUpsText(resume.followUps)].filter(Boolean).join('\n\n')
  }

  // Retry the actual failed request (including any undelivered corrections), without copying a
  // previous engine's system prompt, memory token or worktree instructions into the new session.
  function retryInstructions(active, item) {
    return [active.instructions, item?.resume && queuedInstructionText(item)].filter(Boolean).join('\n\n')
  }

  function acceptBuild(todoId, active, sourceId) {
    activeBuilds.set(todoId, active)
    db.acceptTodoBuild(todoId, active, sourceId)
    watchStall(todoId, active.sessionId, 'building')
  }

  // Both restart and abnormal completion retry the original task. A held start is visible to
  // explicit retries and later notes, but the queue drain cannot replay it as ordinary chat.
  function holdBuildForRetry(todo, active) {
    if (!active) return
    const queued = db.getTodoQueueItem(todo.id)
    if (queued?.status === 'held' || queued?.status === 'preparing') return
    db.enqueueTodoBuild({
      todoId: todo.id, projectId: todo.projectId, status: 'held', dispatchId: active.dispatchId || '',
      withPlan: active.withPlan || queued?.withPlan, fresh: queued?.fresh, configId: queued?.configId,
      startNotes: [active.instructions, ...(queued?.startNotes || []), queued?.resume?.prompt, ...(queued?.resume?.followUps || [])].filter(Boolean),
    })
  }

  function supersededResumeEvent(item, why) {
    return `排队中的续跑指令${why}，未执行（${item.reason || '续跑'}）：${clampText(queuedInstructionText(item), 600)}`
  }

  function followUpsText(followUps = []) {
    if (!followUps.length) return ''
    return ['## 排队期间收到的后续指令（按时间顺序）', ...followUps.map((t, i) => `${i + 1}. ${t}`)].join('\n')
  }

  // Park a resume while a card is busy or every slot is taken. The instruction lives on the todo_queue row
  // (survives a restart); a later instruction for the same card is appended, never replaces the earlier one.
  async function queueResume(todo, {
    reason, prompt,
    keepPhase = false,
    rework = false,
    admission = null,
    queuedDuringRunId = '', queuedDuringDispatchId = '',
    queuedAt = 0,
    caller = '',
  }) {
    if (todo.projectId === db.getAdhocProject().id) requireAdhocAgent(todo.agentId)
    const max = maxConcurrentBuilds()
    const existing = db.getTodoQueueItem(todo.id)
    const full = occupiedBuildSlots() >= max
    const alreadyRunning = isTrackedBuild(todo.id) || activeReviews.has(todo.id) || reservingReviews.has(todo.id) || inFlightMerges.has(todo.id)
    const pause = quotaPauseForTodo(todo) // #75
    const midRunId = String(queuedDuringRunId || '').trim()
    const midDispatchId = String(queuedDuringDispatchId || '').trim()
    let queueItem
    let event
    if (existing && !existing.resume) {
      // Waiting as a start row (startBuild, maybe fresh / plan): keep that meaning, send this instruction with it.
      queueItem = db.appendTodoQueueStartNote(todo.id, prompt, { dispatchId: existing.dispatchId, reworkId: rework ? nextDispatchId() : '' })
      event = queueItem.status === 'held'
        ? `已保留：${reason}（等待重试时随原任务一并发送）`
        : `已排队：${reason}（本卡已排队等待启动，本次指令将随启动一并发送）`
    } else {
      // A resume row gets the new instruction appended (never replaced) and keeps its place.
      const prev = existing?.resume
      const sameMidRun = Boolean(
        prev
        && ((prev.queuedDuringDispatchId && midDispatchId && prev.queuedDuringDispatchId === midDispatchId)
          || (prev.queuedDuringRunId && midRunId && prev.queuedDuringRunId === midRunId)),
      )
      const resume = prev
        ? {
            ...prev,
            followUps: [...(prev.followUps || []), prompt],
            // Keep mid-run tagging only while every instruction in this row belongs to the same in-flight run;
            // a post-run follow-up clears the tag so it is never wrongly superseded by the earlier run.
            queuedDuringRunId: sameMidRun ? (prev.queuedDuringRunId || midRunId) : '',
            queuedDuringDispatchId: sameMidRun ? (prev.queuedDuringDispatchId || midDispatchId) : '',
          }
        : {
            prompt,
            followUps: [],
            keepPhase,
            ...(midRunId ? { queuedDuringRunId: midRunId } : {}),
            ...(midDispatchId ? { queuedDuringDispatchId: midDispatchId } : {}),
            ...((midRunId || midDispatchId) ? { queuedAt: queuedAt || clock() } : {}),
            ...(caller ? { caller } : {}),
          }
      const reasons = [...new Set([...(existing?.reason ? existing.reason.split('；') : []), reason].filter(Boolean))].join('；')
      queueItem = db.upsertTodoQueueResume({
        todoId: todo.id,
        projectId: todo.projectId,
        priority: RESUME_QUEUE_PRIORITY,
        reason: reasons,
        resume,
      })
      event = pause
        ? `额度耗尽，暂停派发：已排队：${reason}。本次指令已保存，暂停解除后自动继续`
        : (alreadyRunning && (midRunId || midDispatchId))
          ? `本卡正在构建中，已暂存：${reason}（若本轮先顺利完工进入待处理将自动作废以免过期纠偏重复返工；若需立刻转向请使用 interrupt=true / 打断并纠偏）`
          : alreadyRunning
            ? `本卡正在运行，已排队：${reason}。当前回合结束后自动按序执行`
            : full
              ? `并发已满（上限 ${max}），已排队：${reason}。本次指令已保存，名额释放后自动继续`
              : `已排队：${reason}（本卡已有排队指令，按顺序合并执行）`
    }
    const updated = db.updateTodo(todo.id, {
      ...admission,
      timeline: [...(db.getTodo(todo.id)?.timeline || []), { at: clock(), event }],
    })
    if (pause) notePausedOnCard(todo.id, pause, builderAgentForTodo(todo))
    emit('core.todo.queued', { todo: db.getTodo(todo.id) || updated, queueItem })
    if (!full && !pause && !alreadyRunning) await drainTodoQueue()
    const stillQueued = db.getTodoQueueItem(todo.id)
    const effectiveMidRunId = String(stillQueued?.resume?.queuedDuringRunId || '')
    const effectiveMidDispatchId = String(stillQueued?.resume?.queuedDuringDispatchId || '')
    return {
      queued: Boolean(stillQueued),
      ...(Boolean(stillQueued && (effectiveMidRunId || effectiveMidDispatchId)) ? { queuedDuringActiveRun: true, activeRunId: effectiveMidRunId } : {}),
      todo: db.getTodo(todo.id),
      queueItem: stillQueued || queueItem,
    }
  }

  /**
   * When an in-flight build turn completes cleanly into `review` / `confirm`, any instruction queued
   * *while that same run was still executing* was written against stale mid-run state. Auto-cancel it
   * before draining `todo_queue` so an already-finished task never gets kicked into redundant Round 2,
   * while recording the cancelled text on the timeline and in Chief's completion wake.
   */
  function discardStaleMidRunQueue(todoId, active, completedRunId = '', eventsToEmit = null) {
    const qRow = db.getTodoQueueItem(todoId)
    const r = qRow?.resume
    if (!r) return null
    const rid = String(completedRunId || active?.runId || '').trim()
    const did = String(active?.dispatchId || '').trim()
    const matchesRun = Boolean(
      (r.queuedDuringDispatchId && did && r.queuedDuringDispatchId === did)
      || (r.queuedDuringRunId && rid && r.queuedDuringRunId === rid),
    )
    if (!matchesRun) return null
    db.removeTodoFromQueue(todoId)
    const summary = clampText(queuedInstructionText(qRow), 220)
    const timelineEvent = `本轮构建已顺利完工，运行中暂存的未送达纠偏/补充指令已自动作废（避免基于过期中间态重复返工）：${summary}`
    const wakeNote = `注意：本轮运行期间曾暂存未送达指令（「${summary}」），因本轮已顺利完工，系统已自动取消该过期指令且未触发重复返工；请先核验本轮成果，如仍需修改再显式发起 request_changes / message_todo。`
    const evPayload = { todoId, runId: rid, reason: 'completed_before_delivery', text: summary }
    if (eventsToEmit) eventsToEmit.push({ type: 'core.todo.queue.superseded', payload: evPayload })
    else emit('core.todo.queue.superseded', evPayload)
    return { text: summary, timelineEvent, wakeNote }
  }

  function isSessionAliveForResume(sessionId, rt = runtime) {
    if (!sessionId || !rt) return false
    if (isSessionUnsettled(sessionId)) return false
    if (typeof rt.getSession === 'function' && !rt.getSession(sessionId)) return false
    return true
  }

  function canResumeBuild(todo, project, rt, buildConfig = null) {
    if (!isSessionAliveForResume(todo.sessionId, rt)) return false
    // Plan confirmations, queued instructions and rework can resume without passing through startBuild.
    const builder = builderAgentForTodo(todo, '', project)
    if (sessionReadOnly(rt, todo.sessionId) !== isReadOnlyAgent(builder, buildConfig, 'builder')) return false
    const existing = rt.getSession?.(todo.sessionId)
    if (buildConfig && existing?.agent === 'hermes' && !sameSessionProfile(rt, todo.sessionId, 'hermes', buildConfig)) {
      return false
    }
    return project?.systemKey !== 'adhoc' || existing?.cwd === project.repoPath
  }

  async function launchOrFallbackResume({ todo, project, buildConfig, prompt, fallbackReason, previousPhase, sourceId }) {
    const rt = ensureRuntimeAvailable()
    if (!canResumeBuild(todo, project, rt, buildConfig)) {
      db.appendTodoTimeline(todo.id, `原会话已不可用，改用新会话执行（${fallbackReason}）`)
      return startBuild({ todoId: todo.id, fresh: true, extraPrompt: prompt, auto: true })
    }
    try {
      ensureWorktreeDeps(todo, project)
      if (buildConfig) rt.setSessionModelConfig?.(todo.sessionId, buildConfig)
      assertAdhocLaunch(todo, project)
      parkedRuns.delete(todo.id)
      const resumeDispatchId = nextDispatchId()
      const resumeConfigId = buildConfig?.id || todo.activeConfigId
      const resumeTriedConfigs = mergeTriedConfigIds([], resumeConfigId)
      const runRes = rt.run(todo.sessionId, prompt, {
        ...(buildConfig ? { modelConfig: buildConfig } : {}),
        settlement: {
          stage: 'build',
          todoId: todo.id,
          agentId: todo.agentId,
          configId: resumeConfigId,
          dispatchId: resumeDispatchId,
          withPlan: false,
          triedConfigIds: resumeTriedConfigs,
          instructions: prompt,
        },
      })
      if (project?.systemKey === 'adhoc' && todo.lastError) db.updateTodo(todo.id, { lastError: '' })
      const runId = String(runRes?.run_id || '')
      acceptBuild(todo.id, {
        runId,
        sessionId: todo.sessionId,
        agentId: todo.agentId,
        configId: resumeConfigId,
        triedConfigIds: resumeTriedConfigs,
        withPlan: false,
        instructions: prompt,
        dispatchId: resumeDispatchId,
      }, sourceId)
      if (previousPhase === 'confirm' && !sourceId) emit('core.todo.build.started', { todo, sessionId: todo.sessionId, runId, configId: buildConfig?.id || todo.activeConfigId })
      return { resumed: true, runId, sessionId: todo.sessionId, todo: db.getTodo(todo.id) }
    } catch (err) {
      const msg = clampText(String(err?.message || err), MAX_LAST_ERROR_CHARS)
      const cur = db.getTodo(todo.id)
      if (cur && cur.phase === 'building' && !activeBuilds.has(todo.id)) {
        const rollbackPhase = previousPhase && previousPhase !== 'building' && !isTerminalPhase(previousPhase) ? previousPhase : 'failed'
        const rolled = db.updateTodo(todo.id, {
          phase: rollbackPhase,
          lastError: msg,
          timeline: [...(cur.timeline || []), { at: clock(), event: `续跑启动异常，已回滚至 ${rollbackPhase}：${msg}` }],
        })
        emit('core.todo.build.failed', { todo: rolled, error: msg, errorCode: err?.code })
      }
      throw err
    }
  }
  // Replay a queued resume in the card's existing build session. When that session is gone (no id, or the runtime
  // no longer knows it, e.g. after its session table was cleared) the instruction becomes the first prompt of a
  // fresh start instead of failing the card.
  async function resumeQueuedBuild(todo, item) {
    if (Number(todo?.quotaBlockedAt || 0) > 0) {
      return { queued: false, blocked: true, todo }
    }
    const project = executionProject(todo, { resume: true })
    const { config: buildConfig } = resolveTodoBuildConfig(todo, project)
    const rt = ensureRuntimeAvailable()
    const prompt = queuedInstructionText(item)
    if (!canResumeBuild(todo, project, rt, buildConfig)) {
      db.appendTodoTimeline(todo.id, `原会话已不在，改用新会话执行排队指令（${item.reason || '续跑'}）`)
      return startBuild({ todoId: todo.id, fresh: true, extraPrompt: prompt, auto: true, fromQueue: true })
    }
    // A kept-phase row (e.g. messageTodo queued while settlingRuns/activeGates moved card to review/failed)
    // must transition back to `building` before launching so settleBuildRun's isCurrentBuild matches.
    const previousPhase = todo.phase
    const buildEvent = todo.phase === 'building'
      ? ''
      : (canTransition(todo.phase, 'START_BUILD')
          ? 'START_BUILD'
          : (canTransition(todo.phase, 'REQUEST_CHANGES') ? 'REQUEST_CHANGES' : ''))
    const needsBuilding = Boolean(buildEvent)
    const phase = needsBuilding ? transitionPhase(todo.phase, buildEvent) : todo.phase
    const updated = db.updateTodo(todo.id, {
      phase,
      ...(needsBuilding ? { reviewSha: '' } : {}),
      modelState: resetModelStateForTurn(todo, buildConfig),
      timeline: [...(todo.timeline || []), { at: clock(), event: `并发名额已释放，继续执行排队指令（${item.reason || '续跑'}）` }],
    })
    const launched = await launchOrFallbackResume({
      todo: updated,
      project,
      buildConfig,
      prompt,
      fallbackReason: item.reason || '续跑',
      previousPhase,
      sourceId: item.dispatchId,
    })
    if (launched?.runId) {
      emit('core.todo.build.started', { todo: db.getTodo(todo.id) || updated, sessionId: todo.sessionId, runId: launched.runId, configId: buildConfig?.id || todo.activeConfigId })
    }
    return { queued: false, resumed: true, todo: db.getTodo(todo.id) || updated, sessionId: launched?.sessionId || todo.sessionId, runId: launched?.runId || '' }
  }

  // A prepared dispatch has already chosen an exact agent/config pair. Recheck it
  // at dequeue too: either may disappear while the recovered row waits for quota.
  function validAssignment(agentId, configId) {
    const agent = db.getAgent(agentId)
    return agent && !['chief', 'reviewer'].includes(agent.role) && (!configId || agent.modelConfigs.some(c => c.id === configId))
  }

  function holdInvalidAssignment(todo, row) {
    if (validAssignment(todo.agentId, row.configId)) return ''
    const error = `准备阶段指定的主程 ${todo.agentId} 或配置 ${row.configId} 已不可用，请重新选择后重试`
    db.enqueueTodoBuild({ ...row, status: 'held' })
    db.updateTodo(todo.id, { phase: 'failed', lastError: error, timeline: [...todo.timeline, { at: clock(), event: error }] })
    return error
  }

  // #75: the next queue row (priority DESC, created_at ASC) whose builder agent is not quota-paused. Rows of a paused
  // agent stay in todo_queue untouched (same priority and position) so they leave in their original order once
  // the pause is lifted. Rows the drain loop will discard anyway (card gone / no longer queued) are returned as-is.
  function nextDispatchableQueueItem() {
    const pausedByAgent = new Map()
    for (const row of db.listTodoQueue()) {
      const todo = db.getTodo(row.todoId)
      if (todo && (isCardBusy(todo.id) || pendingCardStop(todo))) continue
      const live = todo && (todo.phase === 'queued' || (row.resume?.keepPhase && !isTerminalPhase(todo.phase)))
      if (live) {
        if (Number(todo.quotaBlockedAt || 0) > 0) continue
        if (
          todo.phase === 'confirm'
          && row.resume?.keepPhase
          && ((todo.question && !todo.question.answeredAt) || (todo.plan && !todo.plan.confirmedAt))
        ) continue
        if (db.getUnmetDependencies(todo).length > 0) continue
        if (!row.resume && row.dispatchId && row.configId && holdInvalidAssignment(todo, row)) continue
        const agent = builderAgentForTodo(todo)
        const key = agent?.id || ''
        if (!pausedByAgent.has(key)) pausedByAgent.set(key, agent ? syncQuotaPause(agent) : null)
        const pause = pausedByAgent.get(key)
        if (pause) {
          notePausedOnCard(todo.id, pause, agent)
          continue
        }
        const rowCfg = row.configId && Array.isArray(agent?.modelConfigs)
          ? agent.modelConfigs.find(c => c.id === row.configId)
          : agent?.modelConfigs?.[0]
        const buildEngine = resolveRuntimeEngine(rowCfg?.harness || agent?.harness)
        if (harnessUpdater.isUpdating(buildEngine)) continue
      }
      if (!live) db.removeTodoFromQueue(row.todoId)
      return row
    }
    return null
  }

  async function drainTodoQueue({ handle = null } = {}) {
    if (shuttingDown) return []
    const maxConcurrent = maxConcurrentBuilds()
    const started = []
    for (const launch = openDrainHandle(handle); !shuttingDown && occupiedBuildSlots() < maxConcurrent && !drainHandleEnded(launch);) { // #64 detached launch
      const next = nextDispatchableQueueItem()
      if (!next) break
      const todo = db.getTodo(next.todoId)
      const keepPhase = Boolean(next.resume?.keepPhase && todo && !isTerminalPhase(todo.phase))
      if (!todo || (todo.phase !== 'queued' && !keepPhase)) continue
      // A row is either a resume (resume_json) or a start (fresh / with_plan / config_id), never both. Writers keep
      // it that way; a row that still carries both (hand-edited or older database) runs as the explicit start, and
      // the resume text it would have replayed is written to the timeline instead of being chosen silently.
      const contradictory = Boolean(next.resume && (next.fresh || next.withPlan))
      if (contradictory) db.appendTodoTimeline(todo.id, supersededResumeEvent(next, `与全新启动标记冲突（队列行状态矛盾），已按${next.fresh ? '全新' : '方案模式'}启动执行`))
      try {
        const res = next.resume && !contradictory
          ? await resumeQueuedBuild(todo, next)
          : await startBuild({
            todoId: todo.id,
            configId: next.configId,
            explicitConfig: Boolean(next.configId),
            withPlan: next.withPlan,
            fresh: next.fresh,
            fromQueue: true,
            auto: true,
          })
        // #75: the start was gated after all (row re-queued by startBuild) → stop this pass instead of spinning.
        if (res?.quotaPaused) break
        if (!res?.cancelled && !res?.alreadyRunning) started.push(res)
      } catch (err) {
        if (shuttingDown) break
        db.removeTodoFromQueue(todo.id)
        const pending = next.resume && !contradictory ? queuedInstructionText(next) : followUpsText(next.startNotes || [])
        const cur = db.getTodo(todo.id) || todo
        db.updateTodo(todo.id, {
          phase: !err.workspaceBlocked && canTransition(cur.phase, 'CANCEL') ? transitionPhase(cur.phase, 'CANCEL') : 'failed',
          lastError: String(err?.message || err),
          ...(pending ? { timeline: [...(cur.timeline || []), { at: Date.now(), event: `排队任务出队启动失败：${clampText(String(err?.message || err), 300)}；未执行的排队指令：${clampText(pending, 600)}` }] } : {}),
        })
      }
    }
    return started
  }

  // Keep the original review as the owner while a replacement review or a rework
  // waits for cancellation. A rejected stop must leave its terminal handler intact.
  async function stopReviewForReplacement(todoId, review) {
    assertNotCancelling(todoId)
    cancellingTodos.add(todoId)
    const replacement = Promise.withResolvers()
    review.replacing = replacement.promise
    markWatchdogStopping(review.sessionId, 'review', todoId, review.dispatchId)
    try {
      const stopped = await stopStalledSession(review.sessionId)
      if (shuttingDown) return
      if (!stopped.ok) throw new Error(stopped.error || '引擎未确认停止')
      if (activeReviews.get(todoId) !== review) throw new Error('取消期间任务状态已变化，请刷新后重试')
      activeReviews.delete(todoId)
      forgetStall(todoId)
      recordSupersededCardRun(review, todoId, { stage: 'review', replaced: true })
    } finally {
      clearWatchdogStopping(review.sessionId, review.dispatchId)
      cancellingTodos.delete(todoId)
      delete review.replacing
      replacement.resolve()
    }
  }

  // configId / explicitConfig / triedConfigIds are set by the failover paths: they start the fallback config that
  // selectNextFallbackConfig chose (otherwise pickStartConfig goes back to the config that has just failed when
  // modelCooldownMinutes=0) and carry the configs already tried in this round.
  async function runIndependentReview({ todoId, reviewerAgentId = '', caller = 'user', configId = '', explicitConfig = false, triedConfigIds = [] }) {
    if (shuttingDown) return { cancelled: true }
    let todo = db.getTodo(todoId)
    if (!todo) throw new Error(`Todo not found: ${todoId}`)
    assertStopConfirmed(todo)
    if (hasPendingTodoOutbox(todo.id)) {
      await flushPendingTodoOutbox({ todoId: todo.id, drainAfter: false })
      todo = db.getTodo(todoId)
      if (!todo) throw new Error(`Todo not found: ${todoId}`)
      if (hasPendingTodoOutbox(todo.id)) {
        throw Object.assign(new Error('该任务卡仍有待同步的终态结算，请稍后再试'), { status: 409 })
      }
    }
    const project = executionProject(todo)
    if (!project) throw new Error(`Project not found: ${todo.projectId}`)
    const rt = ensureRuntimeAvailable()

    const revCheck = validateChiefReviewerDispatch({
      project,
      todo,
      requestedReviewerId: reviewerAgentId,
      builderAgentId: todo.agentId || project.ownerAgentId || '',
      caller,
    })
    const reviewer = pickAgentByRole(revCheck.reviewerAgentId || todo.reviewerAgentId || project.reviewerAgentId, 'reviewer')
    if (!reviewer) throw new Error('未找到可用的独立审查官 Agent')
    if (caller === 'chief') {
      if (reviewer.role !== 'reviewer') {
        throw Object.assign(
          new Error(`「${reviewer.name} (${reviewer.id})」角色为 ${reviewer.role}，不是只读独立审查官（role=reviewer），拒绝启动审查。`),
          { code: 'AGENT_DISPATCH_FORBIDDEN', status: 403 },
        )
      }
      if (todo.agentId && reviewer.id === todo.agentId) {
        throw Object.assign(
          new Error(`禁止由任务卡执行主程「${reviewer.name} (${reviewer.id})」自审本卡，请指定独立的 role=reviewer 审查官。`),
          { code: 'AGENT_DISPATCH_FORBIDDEN', status: 403 },
        )
      }
    }

    if (activeBuilds.has(todo.id) || reservingBuilds.has(todo.id) || activeGates.has(todo.id)
        || inFlightMerges.has(todo.id) || (settlingBuildMeta.has(todo.id) && todo.phase === 'building')) {
      throw Object.assign(new Error('构建或合入尚未结束，请稍后再发起审查'), { status: 409 })
    }
    assertNotCancelling(todo.id)
    const preparation = beginPreparation(todo.id, 'review')
    reservingReviews.set(todo.id, (reservingReviews.get(todo.id) || 0) + 1)
    let movedToReviewing = false
    try {
    let headSha = ''
    let diffSummary = ''
    let reviewBaseDrift = null
    if (todo.worktreePath) {
      const committed = await commitWorktreeChanges(todo.worktreePath, `chore(#${todo.number}): checkpoint before review`, {
        repoPath: project.repoPath,
      })
      if (shuttingDown) return { cancelled: true }
      headSha = committed.headSha
      // Re-bootstrap worktree dependencies removed during git commit so the reviewer can run tests/linters.
      ensureWorktreeDeps(todo, project)
      const snap = await captureWorktreeSnapshot({
        repoPath: project.repoPath,
        worktreePath: todo.worktreePath,
        baseBranch: todo.baseBranch || project.defaultBranch || 'main',
        baseSha: todo.baseSha,
      })
      if (shuttingDown) return { cancelled: true }
      reviewBaseDrift = snap.baseDrift?.available ? snap.baseDrift : null
      db.updateTodo(todo.id, { diffs: snap.diffs, diffStat: snap.diffStat })
      diffSummary = snap.diffs.length
        ? snap.diffs.map(d => `${d.status} ${d.path} (+${d.additions}/-${d.deletions})`).join('\n')
        : '（警告：当前工作树相对于基准分支未检测到代码变更，0 files changed）'
    }

    if (preparation.cancelled) return { cancelled: true, todo: db.getTodo(todo.id) }
    const previousReview = activeReviews.get(todo.id)
    if (previousReview) {
      await stopReviewForReplacement(todo.id, previousReview)
      if (preparation.cancelled) return { cancelled: true }
    }
    const latestBeforeReview = db.getTodo(todo.id)
    if (!latestBeforeReview) throw new Error(`Todo not found: ${todo.id}`)
    const baseReviewTodo = latestBeforeReview
    const nextPhase = baseReviewTodo.phase === 'reviewing'
      ? 'reviewing'
      : transitionPhase(baseReviewTodo.phase, 'START_REVIEW')

    const priorReviewCtx = extractPriorReviewContext(baseReviewTodo)
    const gitHandoff = (todo.worktreePath && priorReviewCtx?.previousHeadSha)
      ? await inspectIncrementalReviewHandoff({
          worktreePath: todo.worktreePath,
          prevHeadSha: priorReviewCtx.previousHeadSha,
          headSha,
          baseSha: todo.baseSha,
          diffBaseSha: reviewBaseDrift?.diffBaseSha || '',
        })
      : null
    if (shuttingDown) return { cancelled: true }
    if (preparation.cancelled) return { cancelled: true, todo: db.getTodo(todo.id) }
    const reviewHandoff = priorReviewCtx
      ? { ...priorReviewCtx, git: gitHandoff }
      : null

    const cooldowns = db.listCooldownsForAgent(reviewer.id)
    const buildModelInfo = resolveTodoBuildModelInfo(baseReviewTodo, project)
    const pick = pickStartConfig({
      agent: reviewer,
      preferredConfigId: configId,
      explicit: Boolean(explicitConfig && configId),
      cooldowns,
      quotaSnapshots: db.listQuotaProviders(),
      avoidFamily: buildModelInfo?.family || '',
      nowMs: clock(),
    })
    const reviewPickNote = describeStartPick(pick, agentCooldownMs(reviewer))
    const reviewStartPick = (pick.reason || pick.crossFamily || pick.quota) ? summarizeStartPick(pick, reviewPickNote) : null
    const engine = resolveRuntimeEngine(pick.config.harness)
    if (harnessUpdater.isUpdating(engine)) {
      throw Object.assign(new Error(`引擎 ${engine} 正在更新中，请等待更新完成后再试`), { status: 409, code: 'HARNESS_UPDATE_IN_PROGRESS' })
    }
    const session = rt.createSession({
      title: `Review #${todo.number}: ${todo.title}`,
      agent: engine,
      cwd: todo.worktreePath || project.repoPath || workspaceDir,
      modelConfig: pick.config,
      role: 'reviewer',
      readOnly: isReadOnlyAgent(reviewer, pick.config, 'reviewer'),
    })

    const staleReviewSids = new Set([
      todo.reviewSessionId,
      latestBeforeReview?.reviewSessionId,
      previousReview?.sessionId,
    ].filter(sid => sid && sid !== session.id))

    const updated = db.updateTodo(todo.id, {
      phase: nextPhase,
      lastError: '',
      reviewerAgentId: reviewer.id,
      reviewActiveConfigId: pick.config.id,
      reviewModelState: resetModelStateForTurn({ modelState: {} }, pick.config),
      reviewSessionId: session.id,
      timeline: [
        ...(baseReviewTodo.timeline || []),
        ...(reviewPickNote ? [{
          at: clock(),
          reviewDispatchId: preparation.dispatchId,
          event: reviewPickNote,
          kind: 'routing.pick',
          routingReason: pick.reason,
          selectedConfigId: pick.config.id,
          preferredConfigId: pick.preferred.id,
          ...(pick.crossFamily ? { crossFamily: pick.crossFamily } : {}),
          ...(pick.quota ? { quotaProviderId: pick.quota.providerId, quotaResetAt: pick.quota.resetAt } : {}),
        }] : []),
        { at: Date.now(), reviewDispatchId: preparation.dispatchId, event: `启动独立审查：${reviewer.name} / ${formatConfigLabel(pick.config, pick.index)}` },
        ...(reviewHandoff?.git?.note ? [{
          at: clock(),
          reviewDispatchId: preparation.dispatchId,
          kind: 'review.handoff',
          handoffStatus: reviewHandoff.git.status,
          previousHeadSha: reviewHandoff.previousHeadSha || '',
          event: `增量审查交接：${reviewHandoff.git.note}`,
        }] : []),
        ...(reviewBaseDrift?.notice ? [{ at: Date.now(), event: reviewBaseDrift.notice }] : []),
      ],
    })
    movedToReviewing = true
    for (const staleSid of staleReviewSids) retireCardSession(staleSid, rt)

    const prompt = buildReviewPrompt({
      todo: updated,
      project,
      agent: reviewer,
      memoryHome: collectRelevantMemories({ projectId: project.id, agentId: reviewer.id, purpose: 'review', todoId: todo.id }),
      documentIndex: collectRelevantDocuments({ projectId: project.id, topicId: todo.topicId, todoId: todo.id, purpose: 'review' }),
      diffSummary,
      testGate: updated.testGate,
      headSha,
      baseDrift: reviewBaseDrift,
      reviewHandoff,
      routingNote: reviewPickNote,
    })

    const reviewRoutingMeta = {
      reason: pick.reason || '',
      note: reviewPickNote,
      configId: pick.config.id,
      preferredConfigId: pick.preferred?.id || '',
      buildFamily: buildModelInfo?.family || '',
      reviewerFamily: detectModelFamily(pick.config),
      ...(pick.crossFamily ? { crossFamily: { ...pick.crossFamily } } : {}),
      ...(pick.quota ? { quota: { providerId: pick.quota.providerId || '', label: pick.quota.label || '', resetAt: Number(pick.quota.resetAt || 0) } } : {}),
    }
    const activeHandoffMeta = reviewHandoff
      ? {
          previousHeadSha: reviewHandoff.previousHeadSha || '',
          previousVerdict: reviewHandoff.previousVerdict || '',
          previousChangesRequestedSummary: reviewHandoff.previousChangesRequestedSummary || '',
          previousChangesRequestedHeadSha: reviewHandoff.previousChangesRequestedHeadSha || '',
          previousChangesRequestedAt: Number(reviewHandoff.previousChangesRequestedAt || 0),
          previousSummaryFullChars: Number(reviewHandoff.previousSummaryFullChars || 0),
          previousSummaryTruncated: Boolean(reviewHandoff.previousSummaryTruncated),
          status: reviewHandoff.git?.status || (reviewHandoff.previousHeadSha ? 'none' : 'legacy_no_sha'),
          commitCount: Number(reviewHandoff.git?.commitCount || 0),
          rewritten: Boolean(reviewHandoff.git?.rewritten),
        }
      : null

    parkedRuns.delete(todo.id)
    const reviewTriedConfigs = mergeTriedConfigIds(triedConfigIds, pick.config.id)
    const runResult = rt.run(session.id, prompt, {
      modelConfig: pick.config,
      memoryIncluded: true,
      settlement: {
        stage: 'review',
        todoId: todo.id,
        agentId: reviewer.id,
        configId: pick.config.id,
        dispatchId: preparation.dispatchId,
        targetHeadSha: headSha,
        triedConfigIds: reviewTriedConfigs,
        routing: reviewRoutingMeta,
        handoff: activeHandoffMeta,
      },
    })
    const runId = String(runResult?.run_id || '')
    activeReviews.set(todo.id, {
      runId,
      sessionId: session.id,
      agentId: reviewer.id,
      configId: pick.config.id,
      triedConfigIds: reviewTriedConfigs,
      targetHeadSha: headSha,
      dispatchId: preparation.dispatchId,
      routing: reviewRoutingMeta,
      handoff: activeHandoffMeta,
    })
    movedToReviewing = false
    watchStall(todo.id, session.id, 'reviewing')
    emit('core.todo.review.started', {
      todo: updated,
      sessionId: session.id,
      runId,
      ...(reviewBaseDrift ? { baseDrift: reviewBaseDrift } : {}),
      ...(reviewStartPick ? { startPick: reviewStartPick } : {}),
      ...(activeHandoffMeta ? { handoff: { status: activeHandoffMeta.status, previousHeadSha: activeHandoffMeta.previousHeadSha, commitCount: activeHandoffMeta.commitCount, rewritten: activeHandoffMeta.rewritten } } : {}),
    })
    return {
      todo: updated,
      sessionId: session.id,
      runId,
      headSha,
      ...(reviewBaseDrift ? { baseDrift: reviewBaseDrift } : {}),
      ...(reviewStartPick ? { startPick: reviewStartPick } : {}),
      ...(activeHandoffMeta ? { handoff: { status: activeHandoffMeta.status, previousHeadSha: activeHandoffMeta.previousHeadSha, commitCount: activeHandoffMeta.commitCount, rewritten: activeHandoffMeta.rewritten } } : {}),
    }
    } catch (err) {
      if (movedToReviewing && !activeReviews.has(todo.id)) {
        const cur = db.getTodo(todo.id)
        if (cur && cur.phase === 'reviewing') {
          const msg = clampText(String(err?.message || err), MAX_LAST_ERROR_CHARS)
          const rolled = db.updateTodo(todo.id, {
            phase: canTransition(cur.phase, 'BUILD_FAILED') ? transitionPhase(cur.phase, 'BUILD_FAILED') : 'failed',
            lastError: msg,
            timeline: [...(cur.timeline || []), { at: Date.now(), event: `启动独立审查异常中止，已立即回滚为 failed：${msg}` }],
          })
          emit('core.todo.review.failed', { todo: rolled, error: msg })
          await wakeManagingTopic(rolled, 'review_failed', `启动独立审查异常：${msg}`)
        }
      }
      throw err
    } finally {
      preparation.finish()
      const left = (reservingReviews.get(todo.id) || 1) - 1
      if (left <= 0) reservingReviews.delete(todo.id)
      else reservingReviews.set(todo.id, left)
      if (!preparation.cancelled && !reservingReviews.has(todo.id) && !activeReviews.has(todo.id) && db.listTodoQueue().length > 0) {
        await drainTodoQueue().catch(() => {})
      }
    }
  }

  // Both entry points acquire the card before the first await, including forced completion.
  async function withTodoFinalization(input, finish) {
    let todo = db.getTodo(input.todoId)
    if (!todo) throw new Error(`Todo not found: ${input.todoId}`)
    assertStopConfirmed(todo)
    if (hasPendingTodoOutbox(todo.id)) {
      await flushPendingTodoOutbox({ todoId: todo.id, drainAfter: false })
      todo = db.getTodo(input.todoId)
      if (!todo) throw new Error(`Todo not found: ${input.todoId}`)
      if (hasPendingTodoOutbox(todo.id)) {
        throw Object.assign(new Error('该任务卡仍有待同步的终态结算，请稍后再试'), { status: 409 })
      }
    }
    if (isTerminalPhase(todo.phase)) {
      throw Object.assign(new Error(`#${todo.number} 已结束，请勿重复完成或合入`), { status: 409 })
    }
    if (inFlightMerges.has(todo.id)) {
      throw Object.assign(new Error('该任务卡正在合入主分支，请勿重复提交'), { status: 409 })
    }
    assertNotCancelling(todo.id)
    inFlightMerges.add(todo.id)
    try {
      return await finish(todo, input)
    } finally {
      inFlightMerges.delete(todo.id)
      if (db.listTodoQueue().length > 0) await drainTodoQueue().catch(() => {})
    }
  }

  async function ensureMergeGate(todo, project) {
    const required = Boolean(project.testCommand?.trim())
    let gate = todo.testGate
    if (required && !gate?.headSha) {
      if (!canTransition(todo.phase, 'START_MERGE') && todo.phase !== 'merging') {
        throw Object.assign(new Error(`#${todo.number} 测试门禁缺少提交 SHA，当前阶段 ${todo.phase} 不能合入或重跑门禁`), { status: 409 })
      }
      ensureWorktreeDeps(todo, project)
      db.appendTodoTimeline(todo.id, '测试门禁缺少提交 SHA，合入前重新运行')
      try {
        const result = await runTrackedTestGate({
          todoId: todo.id, todoNumber: todo.number, command: project.testCommand, cwd: todo.worktreePath, project, bindGitHead: true,
        })
        if (result.cancelled) throw new Error('测试门禁已中止，拒绝合入')
        gate = result.gate
        db.updateTodo(todo.id, { testGate: gate })
        db.appendTodoTimeline(todo.id, `合入前重跑测试门禁（${gate.headSha.slice(0, 8)}）：${gate.summary}`)
      } finally {
        clearLiveActivity(todo.id)
      }
    }
    if (required && (gate?.executed !== true || !gate.headSha)) throw new Error('尚未通过确定性测试门禁，拒绝合入')
    if (gate?.executed && gate.exitCode !== 0) {
      throw new Error(`测试门禁未通过（exitCode=${gate.exitCode}），拒绝合入`)
    }
    return gate?.executed ? gate.headSha : ''
  }

  function mergeBuild(input) {
    return withTodoFinalization(input, mergeBuildLocked)
  }

  async function mergeBuildLocked(todo, {
    commitMessage = '',
    acceptanceResults = [],
    force = false,
    caller = 'chief',
    callerSessionId = '',
    confirmUnreviewed = false,
    autoMerged = false,
  }) {
    const project = db.getProject(todo.projectId)
    if (!project) throw new Error(`Project not found: ${todo.projectId}`)

    if (isDeployKind(todo.kind) && project.requireHumanForDeploy !== false && caller !== 'user' && !todo.deployApprovedAt) {
      throw new Error('部署类任务必须由用户放行（部署红线）：总管不得直接合入或关闭')
    }

    const isMergeRequired = isMergeRequiredTodo(todo, project)
    // #60 type guard: a workspace project has no branch to merge; it always takes the completion path below.
    if (isMergeRequired && todo.worktreePath && todo.branchName && project.repoPath) {
      const repoKey = canonicalRepoKey(project.repoPath)
      if (inFlightRepoMerges.has(repoKey)) {
        throw Object.assign(new Error('同一主仓库正在合入其他任务卡，请稍后再试'), { status: 409 })
      }
      inFlightRepoMerges.add(repoKey)
      const mergeOpId = randomBytes(6).toString('hex')
      let enteredMerging = false
      let preMergeDrift = null
      let baseBranch = todo.baseBranch || project.defaultBranch || 'main'
      try {
        const expectedGateSha = await ensureMergeGate(todo, project)
        const hasApprovedReview = Boolean(todo.review?.verdict === 'APPROVED' && todo.reviewSha && !todo.review.stale)
        let unreviewedNote = ''
        let confirmedHeadSha = ''
        const binding = await readReviewBinding(todo.worktreePath, { repoPath: project.repoPath })
        if (hasApprovedReview) {
          const problem = reviewBindingProblem(todo, binding)
          if (problem) throw new Error(problem)
        } else {
          const confirmRequired = db.getSettings().confirmUnreviewedMerge !== false
          const headSha = binding?.headSha || ''
          confirmedHeadSha = headSha
          const shortHead = headSha ? headSha.slice(0, 12) : '未知'
          if (confirmRequired) {
            if (caller !== 'user') {
              db.appendTodoTimeline(todo.id, '合入未执行：该代码卡尚未通过独立审查（APPROVED），按安全阀（confirmUnreviewedMerge）总管不得直接合入，请先 run_review 或调用 ask_user 请用户确认')
              throw new Error('尚未通过独立审查（APPROVED），按 confirmUnreviewedMerge 安全阀总管不得直接合入；请先 run_review 或调用 ask_user 请用户确认')
            }
            if (force === true || confirmUnreviewed || (headSha && todo.unreviewedMergeAskSha === headSha)) {
              unreviewedNote = `用户已确认合入未审查分支（HEAD ${shortHead}）`
            } else {
              db.updateTodo(todo.id, {
                unreviewedMergeAskSha: headSha,
                timeline: [...db.getTodo(todo.id).timeline, { at: clock(), event: `尚未通过独立审查（HEAD ${shortHead}），等待用户再次确认未审合入` }],
              })
              try {
                await syncTodoDeliveryCard(todo.id, { trigger: 'unreviewed_merge_confirm' })
              } catch (syncErr) {
                log?.warn?.('[core] unreviewed merge delivery card sync skipped', { todoId: todo.id, error: String(syncErr?.message || syncErr) })
              }
              throw new Error('该代码卡尚未通过独立审查（APPROVED），请再次确认后执行未审合入（confirmUnreviewed）')
            }
          } else {
            unreviewedNote = `无独立审查快照（HEAD ${shortHead}），按工作台设置（confirmUnreviewedMerge=false）放行合入`
          }
        }

        baseBranch = todo.baseBranch || project.defaultBranch || 'main'
        preMergeDrift = await readTodoBaseDrift(todo, project)
        const beforeTip = await readBranchTip(project.repoPath, baseBranch)
        const curBeforeMerge = db.getTodo(todo.id) || todo
        const mergingPhase = curBeforeMerge.phase === 'merging' ? 'merging' : transitionPhase(curBeforeMerge.phase, 'START_MERGE')
        db.updateTodo(todo.id, {
          phase: mergingPhase,
          unreviewedMergeAskSha: '',
          timeline: [
            ...(curBeforeMerge.timeline || []),
            ...(unreviewedNote ? [{ at: clock(), event: unreviewedNote }] : []),
            {
              at: clock(),
              event: `开始合入分支 ${todo.branchName} -> ${baseBranch}${preMergeDrift?.behind > 0 && !preMergeDrift.alreadyMerged ? `（合入前基准分支 ${baseBranch} 已前进 ${preMergeDrift.behind} 提交）` : ''}`,
            },
          ],
        })
        enteredMerging = true

        const mergeRes = await mergeWorktreeBranch({
          repoPath: project.repoPath,
          worktreePath: todo.worktreePath,
          branchName: todo.branchName,
          baseBranch,
          commitMessage: commitMessage || `feat(#${todo.number}): ${todo.title}`,
          expectedGateSha,
          expectedReviewSha: todo.reviewSha,
          confirmedHeadSha,
          deleteBranchAfterMerge: true,
          allowedRoot: worktreesRoot,
        })
        enteredMerging = false // Git already succeeded. Subsequent bookkeeping is never a merge failure.
        const mergedSkills = await skillsChangedBetween(project.repoPath, beforeTip, mergeRes.mergeCommitSha)
        const skillsLine = skillsMergedTimelineText(mergeRes.baseBranch, mergedSkills)
        const mergeRunId = `merge:${todo.id}:${mergeRes.mergeCommitSha}`
        const mergePayload = {
          version: 1,
          stage: 'merge',
          outcome: 'completed',
          todoId: todo.id,
          baseBranch: mergeRes.baseBranch,
          branchName: mergeRes.branchName,
          branchHead: mergeRes.branchHead,
          mergeCommitSha: mergeRes.mergeCommitSha,
          worktreeRemoved: Boolean(mergeRes.worktreeRemoved),
          branchDeleted: Boolean(mergeRes.branchDeleted),
          mergedSkills,
          skillsLine,
          acceptanceResults,
          caller,
          callerSessionId,
          autoMerged: Boolean(autoMerged),
          reviewSha: todo.reviewSha || '',
          expectedGateSha,
          endedAt: clock(),
        }
        const kernelOut = runtime?.commitExternalOutbox?.({
          runId: mergeRunId,
          sessionId: '',
          todoId: todo.id,
          terminalKind: 'merge_completed',
          payload: mergePayload,
        })
        if (kernelOut?.buffered) {
          scheduleOutboxRetry()
          return {
            ok: true,
            deferred: true,
            settlementPending: true,
            todo: db.getTodo(todo.id) || todo,
            merge: mergeRes,
            mergedSkills,
            ...(preMergeDrift ? { baseDrift: preMergeDrift } : {}),
          }
        }
        const settled = consumeMergeSettlementSync({
          todoId: todo.id,
          runId: mergeRunId,
          outbox: kernelOut?.outboxEntry || null,
          inlinePayload: mergePayload,
          fromBoot: false,
        })
        if (settled?.deferred) {
          return {
            ok: true,
            deferred: true,
            settlementPending: true,
            todo: db.getTodo(todo.id) || todo,
            merge: mergeRes,
            mergedSkills,
            ...(preMergeDrift ? { baseDrift: preMergeDrift } : {}),
          }
        }
        const finished = settled?.todo || db.getTodo(todo.id)
        if (settled?.applied && finished) {
          const watchTopicId = db.getTodoWatch(finished.id)?.topicId || finished.topicId
          const activeTopic = watchTopicId ? activeTopicRuns.get(watchTopicId) : null
          const originRunId = (callerSessionId && activeTopic && activeTopic.sessionId === callerSessionId) ? activeTopic.runId : ''
          await wakeManagingTopic(
            finished,
            'merged',
            `已合入 ${mergeRes.baseBranch} (${mergeRes.mergeCommitSha.slice(0, 8)})${skillsLine ? `；${skillsLine}` : ''}`,
            { originRunId },
          )
        }
        return {
          ok: true,
          todo: finished,
          merge: mergeRes,
          mergedSkills,
          ...(preMergeDrift ? { baseDrift: preMergeDrift } : {}),
        }
      } catch (err) {
        if (enteredMerging) {
          const errMsg = String(err?.message || err)
          const errCode = String(err?.outcome || err?.code || '')
          const failRunId = `merge-fail:${todo.id}:${mergeOpId}`
          const failPayload = {
            version: 1,
            stage: 'merge',
            outcome: 'failed',
            todoId: todo.id,
            error: errMsg,
            errorCode: errCode,
            baseBranch,
            branchName: todo.branchName,
            baseDrift: preMergeDrift || null,
            caller,
            endedAt: clock(),
          }
          const kernelFail = runtime?.commitExternalOutbox?.({
            runId: failRunId,
            sessionId: '',
            todoId: todo.id,
            terminalKind: 'merge_failed',
            payload: failPayload,
          })
          if (kernelFail?.buffered) {
            scheduleOutboxRetry()
          } else {
            const settledFail = consumeMergeSettlementSync({
              todoId: todo.id,
              runId: failRunId,
              outbox: kernelFail?.outboxEntry || null,
              inlinePayload: failPayload,
              fromBoot: false,
            })
            if (settledFail?.applied && settledFail.todo) {
              await wakeManagingTopic(settledFail.todo, 'merge_failed', errMsg, { baseDrift: preMergeDrift })
            }
          }
        }
        throw err
      } finally {
        inFlightRepoMerges.delete(repoKey)
      }
    }

    if (isMergeRequired && !todo.mergeCommitSha && !(force === true && caller === 'user')) {
      throw Object.assign(
        new Error(`#${todo.number} 代码卡缺少可合入的工作树或分支记录，且尚未合入主分支，拒绝直接通过 merge_build 标记完成（不再需要的改动请 cancel_build 或关闭卡片）。`),
        { code: 'COMPLETE_REFUSED', status: 409 },
      )
    }

    // Non-code or non-worktree card completion
    if (!force && todo.deliverable && todo.deliverable.delivered === false) {
      throw new Error(`任务卡文本交付尚未通过充分性判定（${todo.deliverable.reason || 'undelivered'}），拒绝关闭`)
    }
    const completeRunId = `merge-complete:${todo.id}:${randomBytes(6).toString('hex')}`
    const completePayload = {
      version: 1,
      stage: 'merge',
      outcome: 'completed',
      nonGitComplete: true,
      todoId: todo.id,
      isWorkspaceProject: isWorkspaceProject(project),
      acceptanceResults,
      caller,
      autoMerged: Boolean(autoMerged),
      endedAt: clock(),
    }
    const kernelComp = runtime?.commitExternalOutbox?.({
      runId: completeRunId,
      sessionId: '',
      todoId: todo.id,
      terminalKind: 'complete_completed',
      payload: completePayload,
    })
    if (kernelComp?.buffered) {
      scheduleOutboxRetry()
      return { ok: true, deferred: true, settlementPending: true, todo: db.getTodo(todo.id) || todo }
    }
    const settledComp = consumeMergeSettlementSync({
      todoId: todo.id,
      runId: completeRunId,
      outbox: kernelComp?.outboxEntry || null,
      inlinePayload: completePayload,
      fromBoot: false,
    })
    if (settledComp?.deferred) {
      return { ok: true, deferred: true, settlementPending: true, todo: db.getTodo(todo.id) || todo }
    }
    return { ok: true, todo: settledComp?.todo || db.getTodo(todo.id) }
  }

  async function retryMerge({ todoId }) {
    let todo = db.getTodo(todoId)
    if (!todo) throw new Error(`Todo not found: ${todoId}`)
    if (inFlightMerges.has(todo.id)) throw Object.assign(new Error('任务卡正在完成或合入，请稍后重试'), { status: 409 })
    if (hasPendingTodoOutbox(todo.id)) {
      await flushPendingTodoOutbox({ todoId: todo.id, drainAfter: false })
      todo = db.getTodo(todoId)
      if (!todo) throw new Error(`Todo not found: ${todoId}`)
      if (hasPendingTodoOutbox(todo.id)) {
        throw Object.assign(new Error('该任务卡仍有待同步的终态结算，请稍后再试'), { status: 409 })
      }
    }
    if (todo.phase === 'done') {
      if (syncWorkJournal(todo.id)) throw new Error('任务卡已完成，完工流水仍待同步，请稍后重试')
      return { ok: true, todo: db.getTodo(todo.id) }
    }
    const nextPhase = transitionPhase(todo.phase, 'RETRY_MERGE')
    const updated = db.updateTodo(todo.id, {
      phase: nextPhase,
      lastError: '',
      timeline: [...(todo.timeline || []), { at: Date.now(), event: '已退回 review 闸门等待重新合入' }],
    })
    return { ok: true, todo: updated }
  }

  function pendingCardStop(todo) {
    // A question can outlive its tracked run. Keep the wire check independent of phase.
    return [todo.sessionId, todo.reviewSessionId].some(sid => sid && (runtime?.pendingCancellation?.(sid)
      || (todo.question && !todo.question.answeredAt && runtime?.isRunning?.(sid))))
  }

  function assertStopConfirmed(todo) {
    if (activeBuilds.get(todo.id)?.recoveringStop || activeReviews.get(todo.id)?.recoveringStop || pendingCardStop(todo)) {
      throw Object.assign(new Error('上一回合尚未确认停止，请稍后再试'), { status: 409 })
    }
  }

  // Card view of stops no engine evidence can confirm any more: why, which engine session to check, and whether the
  // user can release it with confirm_stopped. null while nothing is held (a stop still in its grace is not shown).
  function unconfirmedStopView(todo) {
    if (!runtime?.stopStatus) return null
    const sessions = []
    for (const [role, sessionId] of [['build', todo.sessionId], ['review', todo.reviewSessionId]]) {
      if (!sessionId || sessions.some(s => s.sessionId === sessionId)) continue
      const status = runtime.stopStatus(sessionId)
      if (status.pending && status.held.length) sessions.push({ role, sessionId, acknowledgeable: status.acknowledgeable, held: status.held })
    }
    if (!sessions.length) return null
    return {
      acknowledgeable: sessions.every(s => s.acknowledgeable),
      reason: sessions.map(s => unconfirmedStopText(s)).join('；'),
      hint: UNCONFIRMED_STOP_HINT,
      sessions,
    }
  }

  // The user's explicit confirmation (todo-action confirm_stopped) that the engine turns behind this card's
  // unconfirmed stops have ended. It is the only release for a stop that no engine evidence can confirm (a reconnect
  // or resume of the same session never does). Nothing is sent to the engine. Deferred terminal events and the boot
  // recovery observe the released stops and settle exactly as a confirmed stop would.
  async function confirmStopped({ todoId }) {
    const todo = db.getTodo(todoId)
    if (!todo) throw new Error(`Todo not found: ${todoId}`)
    const view = unconfirmedStopView(todo)
    if (!view) throw Object.assign(new Error('没有需要人工确认的停止'), { status: 409 })
    const refused = view.sessions.find(s => !s.acknowledgeable)
    if (refused) {
      const why = runtime.isRunning?.(refused.sessionId) ? '会话仍在本地运行，请先停止再确认' : '取消仍在等待原回合应答，请稍后再确认'
      throw Object.assign(new Error(why), { status: 409 })
    }
    const released = []
    for (const { sessionId } of view.sessions) {
      const res = runtime.acknowledgeStop(sessionId)
      if (!res?.ok) throw Object.assign(new Error(res?.error || '确认停止失败'), { status: 409 })
      released.push(sessionId)
    }
    db.appendTodoTimeline(todoId, `用户确认原回合已在引擎侧结束（人工确认，不是引擎回报），已解除停止占位：${view.reason}`)
    // #256: if a failed/stopped outbox was held behind this #130 unconfirmed stop, release recoveringStop first
    // and flush the authoritative outbox before falling back to interruptOrphanedRun.
    if (hasPendingTodoOutbox(todoId)) {
      for (const owners of [activeBuilds, activeReviews]) {
        const owner = owners.get(todoId)
        if (owner?.recoveringStop && released.includes(owner.sessionId)) owners.delete(todoId)
      }
      await flushPendingTodoOutbox({ todoId, drainAfter: false })
    }
    // Boot recovery may still hold the card's slot for a stop the previous kernel left; release it here too.
    for (const owners of [activeBuilds, activeReviews]) {
      const owner = owners.get(todoId)
      if (owner?.recoveringStop && released.includes(owner.sessionId)) releaseInterruptedStop(owners, todoId, getAutonomy(), clock())
    }
    await drainTodoQueue()
    return { ok: true, released, todo: db.getTodo(todoId) }
  }

  // #130: the topic side of unconfirmedStopView / confirmStopped, over the chief and executor sessions of a topic.
  function topicStopView(topic) {
    if (!runtime?.stopStatus || !topic) return null
    const sessions = []
    for (const sessionId of topicSessionIds(topic)) {
      const status = runtime.stopStatus(sessionId)
      if (!status.pending || !status.held.length) continue
      const agentId = Object.keys(topic.executorSessions || {}).find(id => topic.executorSessions[id] === sessionId) || ''
      sessions.push({ role: agentId ? 'executor' : 'chief', agentId, sessionId, acknowledgeable: status.acknowledgeable, held: status.held })
    }
    if (!sessions.length) return null
    return {
      acknowledgeable: sessions.every(s => s.acknowledgeable),
      reason: sessions.map(s => unconfirmedStopText(s)).join('；'),
      hint: UNCONFIRMED_TOPIC_STOP_HINT,
      sessions,
    }
  }

  // The user's explicit confirmation that the engine turns behind a topic's unconfirmed stops have ended. Nothing is
  // sent to the engine. A held terminal event settles once (failover included), then queued messages go out.
  async function confirmTopicStopped({ topicId }) {
    const topic = db.getTopic(String(topicId || ''))
    if (!topic) throw Object.assign(new Error(`Topic not found: ${topicId}`), { status: 404 })
    const view = topicStopView(topic)
    if (!view) throw Object.assign(new Error('没有需要人工确认的停止'), { status: 409 })
    const refused = view.sessions.find(s => !s.acknowledgeable)
    if (refused) {
      const why = runtime.isRunning?.(refused.sessionId) ? '会话仍在本地运行，请先停止再确认' : '取消仍在等待原回合应答，请稍后再确认'
      throw Object.assign(new Error(why), { status: 409 })
    }
    const released = []
    for (const { sessionId } of view.sessions) {
      const res = runtime.acknowledgeStop(sessionId)
      if (!res?.ok) throw Object.assign(new Error(res?.error || '确认停止失败'), { status: 409 })
      released.push(sessionId)
    }
    const message = db.appendTopicMessage(topic.id, {
      role: 'system',
      content: `用户确认原回合已在引擎侧结束（人工确认，不是引擎回报），已解除停止占位：${view.reason}`,
      meta: { kind: 'stop_confirmed' },
    })
    emit('core.topic.message', { topicId: topic.id, message })
    emit('core.topic.updated', { topicId: topic.id })
    // #254: flush any post-reboot held outbox (e.g. deferred stop pause or failed run) before draining queue.
    // Live activeTopicRuns entries are still settled by their own pending.then(handleRuntimeEvent) callback.
    await flushPendingTopicOutbox({ topicId: topic.id, drainAfter: false })
    await drainTopicQueue(topic.id)
    return { ok: true, released, topic: db.getTopic(topic.id) }
  }

  const CARD_EVIDENCE_ATT_RE = /\/api\/attachments\/([A-Za-z0-9_-]{4,64})/g

  function collectAttachmentIdsFromDeliverySources({ todo, documents = [], cards = [] }) {
    const ids = new Set()
    const scan = text => {
      const s = String(text || '')
      if (!s) return
      for (const m of s.matchAll(CARD_EVIDENCE_ATT_RE)) ids.add(m[1])
    }
    for (const c of cards) {
      for (const ev of Array.isArray(c?.evidence) ? c.evidence : []) {
        if (ev?.attachmentId) ids.add(ev.attachmentId)
        if (ev?.before?.attachmentId) ids.add(ev.before.attachmentId)
        if (ev?.after?.attachmentId) ids.add(ev.after.attachmentId)
      }
    }
    for (const doc of documents) scan(doc?.content)
    if (todo?.deliverable) scan(JSON.stringify(todo.deliverable))
    for (const msg of Array.isArray(todo?.buildChat) ? todo.buildChat : []) {
      if (msg?.role !== 'run') scan(msg?.text)
    }
    return [...ids]
  }

  function cardDocumentScope({ projectId = '', topicId = '', todoId = '' } = {}) {
    const pid = String(projectId || '').trim()
    const tid = String(topicId || '').trim()
    const cid = String(todoId || '').trim()
    if (cid) return { role: 'card', projectId: pid, topicId: tid, todoId: cid }
    if (tid) return { role: 'topic', projectId: pid, topicId: tid }
    if (pid) return { role: 'project', projectId: pid }
    return { role: 'none' }
  }

  function attachmentRefInCardScope(ref, target, { adhocProjectId = '' } = {}) {
    if (!ref || typeof ref !== 'object') return false
    const adhoc = String(adhocProjectId || '').trim()
    const tPid = String(target.projectId || '').trim()
    const tTid = String(target.topicId || '').trim()
    const tCid = String(target.todoId || '').trim()
    const rPid = String(ref.projectId || '').trim()
    const rTid = String(ref.topicId || '').trim()
    const rCid = String(ref.todoId || '').trim()
    if (tCid) {
      if (rCid && rCid === tCid && (!rPid || rPid === tPid)) return true
      if (adhoc && tPid === adhoc) {
        return Boolean(tTid) && !rCid && rTid === tTid && (!rPid || rPid === adhoc)
      }
      return Boolean(tPid) && rPid === tPid
    }
    if (tTid) {
      if (tPid && (!adhoc || tPid !== adhoc) && rPid === tPid) return true
      return !rPid && !rCid && rTid === tTid
    }
    if (tPid) {
      if (adhoc && tPid === adhoc) return false
      return rPid === tPid
    }
    return false
  }

  function attachmentInCardScope(attId, scope, ownerScopes, { adhocProjectId = '' } = {}) {
    const refs = ownerScopes?.get(attId) || []
    if (!refs.length) return false
    return refs.some(r => attachmentRefInCardScope(r, scope, { adhocProjectId }))
  }

  function repoImageInCardScope(ref, scope) {
    const scopePid = String(scope?.projectId || '').trim()
    const refPid = String(ref?.projectId || '').trim()
    if (!scopePid) return false
    if (refPid && refPid !== scopePid) return false
    const scopeTid = String(scope?.todoId || '').trim()
    const refTid = String(ref?.todoId || '').trim()
    if (scopeTid && refTid && refTid !== scopeTid) return false
    return true
  }

  function collectCardEvidenceAttachmentIds(evidence = []) {
    const ids = []
    for (const ev of Array.isArray(evidence) ? evidence : []) {
      if (ev?.attachmentId) ids.push(ev.attachmentId)
      if (ev?.before?.attachmentId) ids.push(ev.before.attachmentId)
      if (ev?.after?.attachmentId) ids.push(ev.after.attachmentId)
    }
    return ids
  }

  // #248: Fail-closed ownership check for declarative card evidence[] on create / revise.
  // Rejects cross-project documents, attachments, and repo_images without acting as a cross-project existence oracle.
  function assertCardEvidenceScope(evidence = [], scope = {}, { excludeCardId = '' } = {}) {
    const list = Array.isArray(evidence) ? evidence : []
    if (!list.length) return
    const adhocProjectId = db.getAdhocProject?.()?.id || ''
    const docScope = cardDocumentScope(scope)
    const attIds = collectCardEvidenceAttachmentIds(list)
    const attById = attIds.length ? db.getAttachmentsByIds(attIds) : new Map()
    const ownerScopes = attIds.length ? db.getAttachmentOwnerScopes(attIds, { excludeCardId }) : new Map()

    const checkImageSubRef = ref => {
      if (!ref || typeof ref !== 'object') return
      if (ref.kind === 'attachment') {
        const att = attById.get(ref.attachmentId)
        if (!att || !attachmentInCardScope(ref.attachmentId, scope, ownerScopes, { adhocProjectId })) {
          throw cardForbiddenError('证据附件不存在或超出当前项目/任务范围')
        }
      } else if (ref.kind === 'repo_image') {
        if (!repoImageInCardScope(ref, scope)) {
          throw cardForbiddenError('证据仓库图片超出当前项目范围')
        }
      }
    }

    for (const ev of list) {
      if (!ev || typeof ev !== 'object') continue
      if (ev.kind === 'document') {
        const doc = db.getDocument(ev.documentId)
        if (!doc || !documentInReadScope(doc, docScope, { adhocProjectId })) {
          throw cardForbiddenError('证据文档不存在或超出当前项目/任务范围')
        }
      } else if (ev.kind === 'attachment' || ev.kind === 'repo_image') {
        checkImageSubRef(ev)
      } else if (ev.kind === 'before_after') {
        if (ev.before) checkImageSubRef(ev.before)
        if (ev.after) checkImageSubRef(ev.after)
      }
    }
  }

  /**
   * #262: Universal auto-discovery of verified in-scope visual evidence for any pending-decision card
   * (`decision` / `plan` / `delivery`): discovers worktree `evidence/k<N>-*` images (when bound to a todo)
   * AND extracts verified in-scope images from documents explicitly attached in `evidence[]`.
   */
  function discoverCardAutoVisualImages({ todo = null, project = null, evidence = [], scope = {}, excludeCardId = '' } = {}) {
    const found = []
    const seen = new Set()
    const pushImg = img => {
      if (!img) return
      const key = img.kind === 'attachment'
        ? `att:${img.attachmentId}`
        : (img.kind === 'repo_image' ? `repo:${img.projectId || ''}:${img.path || ''}` : '')
      if (!key || seen.has(key)) return
      seen.add(key)
      found.push(img)
    }

    if (todo) {
      for (const img of discoverWorktreeEvidenceImages({ todo, project })) {
        pushImg(img)
      }
    }

    const docIds = [...new Set((Array.isArray(evidence) ? evidence : [])
      .filter(ev => ev?.kind === 'document' && ev.documentId)
      .map(ev => ev.documentId))]
    if (docIds.length > 0) {
      const adhocProjectId = db.getAdhocProject?.()?.id || ''
      const docScope = cardDocumentScope(scope)
      const docs = docIds
        .map(id => db.getDocument(id))
        .filter(doc => doc && documentInReadScope(doc, docScope, { adhocProjectId }))
      if (docs.length > 0) {
        const refAtts = []
        const refRepos = []
        const ATT_RE = /\/api\/attachments\/([A-Za-z0-9_-]{4,64})/g
        const LEGACY_RE = /\/api\/projects\/([A-Za-z0-9_-]{2,80})\/image\?path=([^)\s"'<>]+)/g
        const ASSET_RE = /\/api\/repo-asset\?([^)\s"'<>]+)/g
        for (const doc of docs) {
          const text = String(doc.content || '')
          for (const m of text.matchAll(ATT_RE)) refAtts.push({ id: m[1], docTitle: doc.title || '' })
          for (const m of text.matchAll(LEGACY_RE)) refRepos.push({ pid: m[1], rawPath: m[2], docTitle: doc.title || '' })
          for (const m of text.matchAll(ASSET_RE)) {
            try {
              const sp = new URLSearchParams(m[1])
              const pid = String(sp.get('projectId') || '').trim()
              const rawPath = String(sp.get('path') || '').trim()
              if (pid && rawPath) refRepos.push({ pid, rawPath, docTitle: doc.title || '' })
            } catch {}
          }
        }
        if (refAtts.length > 0) {
          const uniqueIds = [...new Set(refAtts.map(x => x.id))]
          const attById = db.getAttachmentsByIds(uniqueIds)
          const ownerScopes = db.getAttachmentOwnerScopes(uniqueIds, { excludeCardId })
          for (const { id, docTitle } of refAtts) {
            const att = attById.get(id)
            if (!att) continue
            const mime = String(att.mime || '').split(';')[0].trim().toLowerCase()
            if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)) continue
            if (!attachmentInCardScope(id, scope, ownerScopes, { adhocProjectId })) continue
            pushImg({
              kind: 'attachment',
              attachmentId: att.id,
              originalName: att.originalName || '',
              ...(docTitle ? { label: docTitle } : {}),
            })
          }
        }
        for (const { pid, rawPath, docTitle } of refRepos) {
          if (!scope.projectId || pid !== scope.projectId) continue
          let decoded = String(rawPath || '').trim()
          try { decoded = decodeURIComponent(decoded) } catch { continue }
          decoded = decoded.replace(/^\.\//, '')
          if (!decoded || decoded.startsWith('/') || decoded.includes('\\') || decoded.includes('..') || decoded.includes(':') || decoded.includes('\0')) continue
          if (!/\.(png|jpe?g|webp|gif)$/i.test(decoded)) continue
          const effectiveTodoId = scope.todoId && isAllowedWorktreeAssetPath(decoded) ? scope.todoId : ''
          pushImg({
            kind: 'repo_image',
            projectId: pid,
            ...(effectiveTodoId ? { todoId: effectiveTodoId } : {}),
            path: decoded,
            originalName: basename(decoded),
            ...(docTitle ? { label: docTitle } : {}),
          })
        }
      }
    }

    return found
  }

  /**
   * #262: Computes whether any UI source files changed between `todo.uiConfirmedSha` and `binding.headSha`.
   * Fail-closed: if git cannot diff the two commits, treats UI as potentially changed (`true`).
   */
  async function attachUiChangeSinceConfirm(todo, project, binding) {
    if (!binding || !todo?.uiConfirmedSha || !binding.headSha) return binding
    if (binding.headSha === todo.uiConfirmedSha) {
      return { ...binding, uiChangedSinceConfirm: false }
    }
    const changedPaths = await readChangedPathsBetweenCommits(
      todo.worktreePath,
      todo.uiConfirmedSha,
      binding.headSha,
      { repoPath: project?.repoPath || '' },
    ).catch(() => null)
    const uiChanged = changedPaths === null
      ? true
      : extractUiChangedPaths(changedPaths.map(p => ({ path: p }))).length > 0
    return { ...binding, uiChangedSinceConfirm: uiChanged }
  }

  function enrichCardForRead(card) {
    if (!card) return null
    const rawEv = Array.isArray(card.evidence) ? card.evidence : []
    if (!rawEv.length) return card
    const scope = { projectId: card.projectId || '', topicId: card.topicId || '', todoId: card.todoId || '' }
    const docScope = cardDocumentScope(scope)
    const adhocProjectId = db.getAdhocProject?.()?.id || ''
    const attIds = collectCardEvidenceAttachmentIds(rawEv)
    const attById = attIds.length ? db.getAttachmentsByIds(attIds) : new Map()
    const ownerScopes = attIds.length ? db.getAttachmentOwnerScopes(attIds, { excludeCardId: card.id }) : new Map()
    let cachedRepoRoots = undefined
    const resolveRepoRoots = () => {
      if (cachedRepoRoots !== undefined) return cachedRepoRoots
      const roots = []
      const todo = scope.todoId ? db.getTodo(scope.todoId) : null
      if (todo?.worktreePath && existsSync(todo.worktreePath)) {
        roots.push(todo.worktreePath)
      }
      const proj = scope.projectId ? db.getProject(scope.projectId) : null
      const repoDir = String(proj?.repoPath || '').trim()
      if (repoDir && existsSync(repoDir) && !roots.includes(repoDir)) {
        roots.push(repoDir)
      }
      cachedRepoRoots = roots
      return cachedRepoRoots
    }
    const redactedEvidencePlaceholder = kind => ({
      kind,
      exists: false,
      url: '',
    })
    const enrichImgRef = ref => {
      if (!ref || typeof ref !== 'object') return redactedEvidencePlaceholder('unknown')
      if (ref.kind === 'attachment') {
        const rawAtt = attById.get(ref.attachmentId)
        const allowed = Boolean(rawAtt) && attachmentInCardScope(ref.attachmentId, scope, ownerScopes, { adhocProjectId })
        if (!allowed) {
          return redactedEvidencePlaceholder('attachment')
        }
        return {
          kind: 'attachment',
          attachmentId: rawAtt.id,
          url: `/api/attachments/${encodeURIComponent(rawAtt.id)}`,
          exists: true,
          originalName: rawAtt.originalName || '',
          mime: rawAtt.mime || '',
          width: rawAtt.width ?? null,
          height: rawAtt.height ?? null,
          ...(ref.label ? { label: ref.label } : {}),
          ...(ref.caption ? { caption: ref.caption } : {}),
          ...(ref.role ? { role: ref.role } : {}),
        }
      }
      if (ref.kind === 'repo_image') {
        if (!repoImageInCardScope(ref, scope)) {
          return redactedEvidencePlaceholder('repo_image')
        }
        const allowWorktree = Boolean(scope.todoId && isAllowedWorktreeAssetPath(ref.path))
        const proj = scope.projectId ? db.getProject(scope.projectId) : null
        const mainRepoDir = String(proj?.repoPath || '').trim()
        const roots = allowWorktree
          ? resolveRepoRoots()
          : (mainRepoDir && existsSync(mainRepoDir) ? [mainRepoDir] : [])
        let fileExists = false
        for (const root of roots) {
          if (!root || !ref.path || !existsSync(root)) continue
          const abs = resolve(root, ref.path)
          const rel = relative(root, abs)
          if (rel && !rel.startsWith('..') && !isAbsolute(rel) && existsSync(abs)) {
            try {
              const realRoot = realpathSync(root)
              const realAbs = realpathSync(abs)
              const realRel = relative(realRoot, realAbs)
              if (realRel && !realRel.startsWith('..') && !isAbsolute(realRel)) {
                const realRelPosix = realRel.replace(/\\/g, '/')
                if (!allowWorktree || isAllowedWorktreeAssetPath(realRelPosix)) {
                  fileExists = true
                  break
                }
              }
            } catch {
              // continue checking fallback root
            }
          }
        }
        if (!fileExists) {
          return redactedEvidencePlaceholder('repo_image')
        }
        const effectiveTodoId = allowWorktree ? scope.todoId : ''
        return {
          kind: 'repo_image',
          projectId: scope.projectId,
          ...(effectiveTodoId ? { todoId: effectiveTodoId } : {}),
          path: ref.path,
          url: buildRepoAssetUrl({ projectId: scope.projectId, path: ref.path, todoId: effectiveTodoId }),
          exists: true,
          ...(ref.label ? { label: ref.label } : {}),
          ...(ref.caption ? { caption: ref.caption } : {}),
          ...(ref.role ? { role: ref.role } : {}),
        }
      }
      return redactedEvidencePlaceholder(String(ref.kind || 'unknown'))
    }
    const evidence = rawEv.map(ev => {
      if (!ev || typeof ev !== 'object') return redactedEvidencePlaceholder('unknown')
      if (ev.kind === 'attachment' || ev.kind === 'repo_image') return enrichImgRef(ev)
      if (ev.kind === 'document') {
        const rawDoc = db.getDocument(ev.documentId)
        const allowed = Boolean(rawDoc) && documentInReadScope(rawDoc, docScope, { adhocProjectId })
        if (!allowed) {
          return redactedEvidencePlaceholder('document')
        }
        return {
          kind: 'document',
          documentId: rawDoc.id,
          url: `/api/documents/${encodeURIComponent(rawDoc.id)}`,
          exists: true,
          title: rawDoc.title || '',
          docKind: rawDoc.kind || 'note',
          charCount: String(rawDoc.content || '').length,
          ...(ev.label ? { label: ev.label } : {}),
          ...(ev.caption ? { caption: ev.caption } : {}),
        }
      }
      if (ev.kind === 'before_after') {
        return {
          kind: 'before_after',
          before: ev.before ? enrichImgRef(ev.before) : null,
          after: ev.after ? enrichImgRef(ev.after) : null,
          isNew: !ev.before,
          ...(ev.label ? { label: ev.label } : {}),
          ...(ev.caption ? { caption: ev.caption } : {}),
        }
      }
      return redactedEvidencePlaceholder(String(ev.kind || 'unknown'))
    })
    return { ...card, evidence }
  }

  function buildHostDeliverySnapshotSync(todo, { extraCards = [], liveBinding = null, baseDrift = null } = {}) {
    const project = db.getProject(todo.projectId)
    const documents = db.listDocuments({ todoId: todo.id, includeContent: true })
    const storedCards = db.listCards({ todoId: todo.id, includeClosed: true, limit: 50 }).cards
    const cards = Array.isArray(extraCards) && extraCards.length > 0
      ? [...storedCards, ...extraCards.filter(Boolean)]
      : storedCards
    const attIds = collectAttachmentIdsFromDeliverySources({ todo, documents, cards })
    const rawAttachmentsById = attIds.length ? db.getAttachmentsByIds(attIds) : new Map()
    const ownerScopes = attIds.length ? db.getAttachmentOwnerScopes(attIds) : new Map()
    const adhocProjectId = db.getAdhocProject?.()?.id || ''
    const todoScope = { projectId: todo.projectId || '', topicId: todo.topicId || '', todoId: todo.id }
    const attachmentsById = new Map()
    for (const [aid, att] of rawAttachmentsById.entries()) {
      if (attachmentInCardScope(aid, todoScope, ownerScopes, { adhocProjectId })) {
        attachmentsById.set(aid, att)
      }
    }
    const reviewerId = String(todo.review?.reviewerAgentId || todo.reviewerAgentId || '').trim()
    const reviewerAgent = reviewerId ? db.getAgent(reviewerId) : null
    return buildDeliverySnapshot({
      todo,
      project,
      documents,
      cards,
      attachmentsById,
      reviewerAgent,
      liveBinding,
      baseDrift,
      now: clock(),
    })
  }

  async function buildHostDeliverySnapshotForTodo(todo, { extraCards = [], liveBinding = undefined, baseDrift = undefined } = {}) {
    const project = db.getProject(todo.projectId)
    let resolvedBinding = liveBinding
    if (resolvedBinding === undefined) {
      resolvedBinding = null
      if (todo.worktreePath && !isWorkspaceProject(project) && existsSync(todo.worktreePath)) {
        try {
          resolvedBinding = await readReviewBinding(todo.worktreePath, { repoPath: project?.repoPath })
          if (resolvedBinding) {
            resolvedBinding = await attachUiChangeSinceConfirm(todo, project, resolvedBinding)
          }
        } catch {
          resolvedBinding = null
        }
      }
    }
    let resolvedDrift = baseDrift
    if (resolvedDrift === undefined) {
      resolvedDrift = null
      try {
        resolvedDrift = await readTodoBaseDrift(todo, project)
      } catch {
        resolvedDrift = null
      }
    }
    return buildHostDeliverySnapshotSync(todo, { extraCards, liveBinding: resolvedBinding, baseDrift: resolvedDrift })
  }

  /**
   * Read-only host-authoritative delivery facts aggregation (#248 OPT-1 Slice 1).
   * Single-card mode (`todoId`): returns authoritative snapshot for that task card.
   * List mode (`!todoId`): returns authoritative snapshots for eligible `review` / deploy-redline /
   * unreviewed-merge (and optionally `done`) task cards matching optional `projectId` / `topicId`.
   * Ignores any caller-supplied facts/overrides.
   */
  async function getDeliverySnapshot({
    todoId = '',
    projectId = '',
    topicId = '',
    includeCompleted = false,
    limit = 50,
  } = {}) {
    const tid = String(todoId || '').trim()
    if (tid) {
      const todo = db.getTodo(tid)
      if (!todo) throw Object.assign(new Error(`Todo not found: ${tid}`), { status: 404 })
      const snapshot = await buildHostDeliverySnapshotForTodo(todo)
      return { ok: true, todoId: todo.id, snapshot }
    }
    const lim = Math.max(1, Math.min(100, Math.floor(Number(limit) || 50)))
    const allTodos = db.listTodos({ projectId: String(projectId || ''), includeArchived: false })
    const filtered = allTodos.filter(t => {
      if (topicId && t.topicId !== String(topicId)) return false
      if (t.phase === 'review') return true
      if (includeCompleted && t.phase === 'done') return true
      if (t.unreviewedMergeAskSha && !isTerminalPhase(t.phase)) return true
      const proj = db.getProject(t.projectId)
      if (isDeployKind(t.kind) && proj?.requireHumanForDeploy !== false && !t.deployApprovedAt && !isTerminalPhase(t.phase)) return true
      return false
    }).slice(0, lim)
    const snapshots = []
    for (const todo of filtered) {
      snapshots.push(await buildHostDeliverySnapshotForTodo(todo))
    }
    return { ok: true, snapshots, total: snapshots.length, capturedAt: clock() }
  }

  function listCards({
    projectId = '',
    topicId = '',
    todoId = '',
    kind = '',
    status = '',
    statuses = null,
    includeClosed = false,
    limit = 50,
    cursor = '',
  } = {}) {
    const page = db.listCards({ projectId, topicId, todoId, kind, status, statuses, includeClosed, limit, cursor })
    const counts = db.cardCounts({ projectId, topicId, todoId })
    return {
      ok: true,
      cards: page.cards.map(enrichCardForRead),
      counts,
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    }
  }

  async function getCard({ cardId = '', id = '', includeObservations = false, includeLiveFacts = false } = {}) {
    const cid = String(cardId || id || '').trim()
    if (!cid) throw cardSchemaError('缺少 cardId')
    const card = db.getCard(cid)
    if (!card) throw cardNotFoundError(cid)
    const out = {
      ok: true,
      card: enrichCardForRead(card),
    }
    if (includeObservations) {
      out.observations = db.listCardObservations(card.id)
    }
    if (includeLiveFacts && card.todoId) {
      const todo = db.getTodo(card.todoId)
      if (todo) out.deliverySnapshot = await buildHostDeliverySnapshotForTodo(todo)
    }
    return out
  }

  const CARD_CREATOR_ROLES = Object.freeze(new Set(['user', 'chief', 'system', 'worker']))

  async function createCard({
    cardId = '',
    lifecycleId = '',
    kind = 'decision',
    projectId = '',
    topicId = '',
    todoId = '',
    title = '',
    summary = '',
    why = '',
    body = '',
    recommendation = '',
    options = undefined,
    questions = undefined,
    evidence = undefined,
    risk = undefined,
    actions = undefined,
    afterSteps = undefined,
    after_steps = undefined,
    facts = undefined,
    caller = '',
    callerAgentId = '',
    callerSessionId = '',
    reason = '',
    ...rest
  } = {}) {
    const role = String(caller || '').trim().toLowerCase()
    if (!CARD_CREATOR_ROLES.has(role)) {
      throw cardForbiddenError(`权限不足：角色 "${role || 'unknown'}" 无权创建或修订声明式卡片`)
    }
    const rawTodoId = String(todoId || '').trim()
    const rawTopicId = String(topicId || '').trim()
    const rawProjectId = String(projectId || '').trim()

    let resolvedTodo = null
    let resolvedTopic = null
    let resolvedProjectId = rawProjectId
    let resolvedTopicId = rawTopicId
    let resolvedTodoId = rawTodoId

    if (rawTodoId) {
      resolvedTodo = db.getTodo(rawTodoId)
      if (!resolvedTodo) throw Object.assign(new Error(`Todo not found: ${rawTodoId}`), { status: 404 })
      if (rawProjectId && rawProjectId !== resolvedTodo.projectId) {
        throw cardForbiddenError('卡片 projectId 与目标任务卡所属项目不一致')
      }
      resolvedProjectId = resolvedTodo.projectId
      if (rawTopicId && resolvedTodo.topicId && rawTopicId !== resolvedTodo.topicId) {
        throw cardForbiddenError('卡片 topicId 与目标任务卡所属话题不一致')
      }
      resolvedTopicId = rawTopicId || resolvedTodo.topicId || ''
    } else if (rawTopicId) {
      resolvedTopic = db.getTopic(rawTopicId)
      if (!resolvedTopic) throw Object.assign(new Error(`Topic not found: ${rawTopicId}`), { status: 404 })
      if (rawProjectId && resolvedTopic.projectId && rawProjectId !== resolvedTopic.projectId) {
        throw cardForbiddenError('卡片 projectId 与目标话题所属项目不一致')
      }
      resolvedProjectId = resolvedTopic.projectId || rawProjectId
    } else if (rawProjectId) {
      const proj = db.getProject(rawProjectId)
      if (!proj) throw Object.assign(new Error(`Project not found: ${rawProjectId}`), { status: 404 })
    } else {
      throw cardSchemaError('创建声明式卡片必须绑定 todoId、topicId 或 projectId 之一')
    }

    const normalized = normalizeCardInput({
      kind,
      title,
      summary,
      why,
      body,
      recommendation,
      options,
      questions,
      evidence,
      risk,
      actions,
      afterSteps: afterSteps ?? after_steps,
      facts,
      ...rest,
    }, { defaultProjectId: resolvedProjectId, defaultTodoId: resolvedTodoId, rejectCallerFacts: true })

    if (role === 'worker' && (normalized.kind !== 'decision' || !resolvedTodo)) {
      throw cardForbiddenError('权限不足：任务卡执行会话仅可为本卡发起 decision 卡片')
    }
    if ((normalized.kind === 'delivery' || normalized.kind === 'plan') && !resolvedTodo) {
      throw cardSchemaError(`${normalized.kind} 卡片必须绑定已存在的 todoId`)
    }

    const targetCardId = String(cardId || '').trim()
    const targetLifecycleId = String(lifecycleId || '').trim()
    let existing = null
    if (targetCardId || targetLifecycleId) {
      const byCard = targetCardId ? db.getCard(targetCardId) : null
      const byLifecycle = targetLifecycleId ? db.getCardByLifecycleId(targetLifecycleId) : null
      if (targetCardId && !byCard) throw cardNotFoundError(targetCardId)
      if (targetLifecycleId && !byLifecycle) throw cardNotFoundError(targetLifecycleId)
      if (byCard && byLifecycle && byCard.id !== byLifecycle.id) {
        throw cardSchemaError('cardId 与 lifecycleId 指向不同卡片')
      }
      existing = byCard || byLifecycle
      if (String(existing.todoId || '') !== resolvedTodoId) {
        throw cardForbiddenError('禁止跨任务卡或跨目标修订已有卡片')
      }
      if (String(existing.topicId || '') !== resolvedTopicId) {
        throw cardForbiddenError('禁止跨话题或跨目标修订已有卡片')
      }
      if (String(existing.projectId || '') !== resolvedProjectId) {
        throw cardForbiddenError('禁止跨项目修订已有卡片')
      }
      if (existing.kind !== normalized.kind) {
        throw cardForbiddenError(`卡片类型不可修改（当前 ${existing.kind}）`)
      }
    }

    assertCardEvidenceScope(
      normalized.evidence,
      { projectId: resolvedProjectId, topicId: resolvedTopicId, todoId: resolvedTodoId },
      { excludeCardId: existing?.id || '' },
    )

    if (normalized.kind === 'decision' || normalized.kind === 'plan' || normalized.kind === 'delivery') {
      const resolvedProj = resolvedProjectId ? db.getProject(resolvedProjectId) : null
      const discovered = discoverCardAutoVisualImages({
        todo: resolvedTodo,
        project: resolvedProj,
        evidence: normalized.evidence,
        scope: { projectId: resolvedProjectId, topicId: resolvedTopicId, todoId: resolvedTodoId },
        excludeCardId: existing?.id || '',
      })
      if (discovered.length > 0) {
        const merged = mergeAutoVisualEvidence(normalized.evidence, discovered)
        if (merged.length !== normalized.evidence.length) {
          normalized.evidence = normalizeCardEvidence(merged, {
            defaultProjectId: resolvedProjectId,
            defaultTodoId: resolvedTodoId,
          })
        }
      }
    }

    let hostFacts = null
    if (resolvedTodo && (normalized.kind === 'delivery' || normalized.kind === 'plan' || normalized.kind === 'note')) {
      const pendingCard = !existing && normalized.evidence.length > 0
        ? [{ id: '__pending__', projectId: resolvedProjectId, evidence: normalized.evidence }]
        : []
      hostFacts = await buildHostDeliverySnapshotForTodo(resolvedTodo, { extraCards: pendingCard })
    }

    const saved = existing
      ? db.reviseCard(existing.id, { ...normalized, facts: hostFacts }, { actor: role, reason })
      : db.createCard({
          ...normalized,
          projectId: resolvedProjectId,
          topicId: resolvedTopicId,
          todoId: resolvedTodoId,
          authorRole: role,
          authorAgentId: String(callerAgentId || ''),
          authorSessionId: String(callerSessionId || ''),
          facts: hostFacts,
        })

    const enriched = enrichCardForRead(saved)
    emit(existing ? 'core.card.revised' : 'core.card.created', { card: enriched })
    return { ok: true, card: enriched, revised: Boolean(existing) }
  }

  /**
   * Automatically settles open/put_aside cards belonging to a todo when a legacy or card action
   * supersedes them (skips cards currently inside `inFlightCardTransitions` so `resolveCard` finishes cleanly).
   */
  function settleSupersededCardsForTodo(todoId, {
    kinds = ['delivery', 'plan', 'decision'],
    via = 'superseded',
    actor = 'system',
    onlyDeployPending = false,
    eventsToEmit = null,
  } = {}) {
    const tid = String(todoId || '').trim()
    if (!tid) return []
    const kindSet = new Set(Array.isArray(kinds) ? kinds : [kinds])
    const active = db.listCards({ todoId: tid, includeClosed: false, limit: 50 }).cards
    const settled = []
    const now = clock()
    for (const c of active) {
      if (!c || !kindSet.has(c.kind)) continue
      if (inFlightCardTransitions.has(c.id)) continue
      if (onlyDeployPending && !(c.kind === 'delivery' && c.facts?.deliveryState?.deployPending)) continue
      try {
        const { card: closed, unchanged } = db.transitionCardStatus({
          cardId: c.id,
          expectedOfferId: c.offerId,
          fromStatuses: ['open', 'put_aside'],
          toStatus: 'resolved',
          actor,
          resolution: {
            action: 'superseded',
            via,
            offerId: c.offerId,
            actor,
            resolvedAt: now,
          },
          resolvedAt: now,
          putAsideAt: 0,
          eventKind: 'resolved',
          eventPayload: { via },
          now,
        })
        if (!unchanged && closed) {
          const enriched = enrichCardForRead(closed)
          if (eventsToEmit) eventsToEmit.push({ type: 'core.card.resolved', payload: { card: enriched, via } })
          else emit('core.card.resolved', { card: enriched, via })
          settled.push(enriched)
        }
      } catch (err) {
        if (isSqliteLockError(err)) throw err
        log?.warn?.('[core] settleSupersededCardsForTodo skipped card', { cardId: c.id, via, error: String(err?.message || err) })
      }
    }
    return settled
  }

  function syncTodoDeliveryCardWithSnapshot(todo, project, snap, { trigger = 'sync', liveBinding = null, baseDrift = null, eventsToEmit = null } = {}) {
    if (!todo || isTerminalPhase(todo.phase) || !snap) return null
    const spec = buildAutoDeliveryCardSpec({ todo, project, snapshot: snap })
    if (!spec) return null

    const normalized = normalizeCardInput(spec, {
      defaultProjectId: todo.projectId || '',
      defaultTodoId: todo.id || '',
      rejectCallerFacts: true,
    })
    const existing = db.findActiveCard({ todoId: todo.id, kind: 'delivery' })
    const nowTs = clock()

    if (existing) {
      const sameFacts = existing.facts?.snapshotOfferId === snap.snapshotOfferId
      const sameTitle = existing.title === normalized.title
      const sameActions = JSON.stringify(existing.actions || []) === JSON.stringify(normalized.actions || [])
      const sameEvidence = JSON.stringify(existing.evidence || []) === JSON.stringify(normalized.evidence || [])
      if (sameFacts && sameTitle && sameActions && sameEvidence) {
        return { ok: true, card: enrichCardForRead(existing), unchanged: true, revised: false }
      }
      const nextFacts = normalized.evidence.length > 0
        ? buildHostDeliverySnapshotSync(todo, {
            extraCards: [{ id: existing.id, projectId: todo.projectId || '', evidence: normalized.evidence }],
            liveBinding,
            baseDrift,
          })
        : snap
      const revised = db.reviseCard(
        existing.id,
        { ...normalized, facts: nextFacts },
        { actor: 'system', reason: trigger, reopenIfPutAside: true, now: nowTs },
      )
      const enriched = enrichCardForRead(revised)
      if (eventsToEmit) eventsToEmit.push({ type: 'core.card.revised', payload: { card: enriched, trigger } })
      else emit('core.card.revised', { card: enriched, trigger })
      return { ok: true, card: enriched, unchanged: false, revised: true }
    }

    const finalFacts = normalized.evidence.length > 0
      ? buildHostDeliverySnapshotSync(todo, {
          extraCards: [{ id: '__auto_delivery__', projectId: todo.projectId || '', evidence: normalized.evidence }],
          liveBinding,
          baseDrift,
        })
      : snap
    const created = db.createCard({
      ...normalized,
      projectId: todo.projectId || '',
      topicId: todo.topicId || '',
      todoId: todo.id,
      authorRole: 'system',
      facts: finalFacts,
      createdAt: nowTs,
    })
    const enriched = enrichCardForRead(created)
    if (eventsToEmit) eventsToEmit.push({ type: 'core.card.created', payload: { card: enriched, trigger } })
    else emit('core.card.created', { card: enriched, trigger })
    return { ok: true, card: enriched, unchanged: false, revised: false }
  }

  /**
   * #255 (OPT-1 Slice 3 + D3A): Automatically synthesizes or revises a pending-approval `delivery` card
   * for tasks requiring human sign-off (UI confirmation, manual merge / confirmUnreviewedMerge, or deploy redline).
   */
  async function syncTodoDeliveryCard(todoId, { trigger = 'sync', snapshot = null, liveBinding = undefined, baseDrift = undefined } = {}) {
    const tid = String(todoId || '').trim()
    if (!tid) return null
    const todo = db.getTodo(tid)
    if (!todo || isTerminalPhase(todo.phase)) return null
    const project = db.getProject(todo.projectId)
    const snap = snapshot || await buildHostDeliverySnapshotForTodo(todo, { liveBinding, baseDrift })
    const resolvedBinding = liveBinding !== undefined ? liveBinding : (snap.diff?.headSha ? { headSha: snap.diff.headSha, clean: snap.diff.worktreeClean !== false, dirtyFiles: snap.diff.dirtyFiles || [] } : null)
    const resolvedDrift = baseDrift !== undefined ? baseDrift : (snap.diff?.baseDrift || null)
    return syncTodoDeliveryCardWithSnapshot(todo, project, snap, { trigger, liveBinding: resolvedBinding, baseDrift: resolvedDrift })
  }

  /**
   * #255 (OPT-1 Slice 3 + D3A): Generates a non-blocking read-only `note` result summary card
   * after `autoMergeAfterReview` merges/completes a backend (or already UI-confirmed) card.
   */
  function createAutoMergedSummaryCardSync(todoId, { mergeRes = null, eventsToEmit = null } = {}) {
    const tid = String(todoId || '').trim()
    if (!tid) return null
    const todo = db.getTodo(tid)
    if (!todo || todo.phase !== 'done') return null
    const project = db.getProject(todo.projectId)
    const mergeSha = String(mergeRes?.mergeCommitSha || todo.mergeCommitSha || '')
    const existingNotes = db.listCards({ todoId: todo.id, kind: 'note', includeClosed: true, limit: 20 }).cards
    const dup = existingNotes.find(c => {
      if (mergeSha) return String(c.facts?.todo?.mergeCommitSha || '') === mergeSha
      return c.facts?.deliveryState?.reasons?.includes('completed') && Number(c.createdAt || 0) >= Number(todo.updatedAt || 0) - 5000
    })
    if (dup) return { ok: true, card: enrichCardForRead(dup), unchanged: true }

    const snap = buildHostDeliverySnapshotSync(todo, { liveBinding: null, baseDrift: null })
    const spec = buildAutoMergedSummaryCardSpec({ todo, project, snapshot: snap, mergeRes })
    if (!spec) return null
    const normalized = normalizeCardInput(spec, {
      defaultProjectId: todo.projectId || '',
      defaultTodoId: todo.id || '',
      rejectCallerFacts: true,
    })
    const created = db.createCard({
      ...normalized,
      projectId: todo.projectId || '',
      topicId: todo.topicId || '',
      todoId: todo.id,
      authorRole: 'system',
      facts: snap,
      createdAt: clock(),
    })
    const enriched = enrichCardForRead(created)
    if (eventsToEmit) eventsToEmit.push({ type: 'core.card.created', payload: { card: enriched, trigger: 'auto_merged_summary' } })
    else emit('core.card.created', { card: enriched, trigger: 'auto_merged_summary' })
    return { ok: true, card: enriched, unchanged: false }
  }

  async function createAutoMergedSummaryCard(todoId, { mergeRes = null } = {}) {
    return createAutoMergedSummaryCardSync(todoId, { mergeRes })
  }

  /**
   * #255 (OPT-1 Slice 3): Automatically synthesizes or revises a `plan` card on the deck when `PLAN_READY` fires.
   */
  function syncTodoPlanCardSync(todoId, { trigger = 'plan_ready', liveBinding = null, baseDrift = null, eventsToEmit = null } = {}) {
    const tid = String(todoId || '').trim()
    if (!tid) return null
    const todo = db.getTodo(tid)
    if (!todo || todo.phase !== 'confirm' || !todo.plan) return null
    const project = db.getProject(todo.projectId)
    const snap = buildHostDeliverySnapshotSync(todo, { liveBinding, baseDrift })
    const spec = buildAutoPlanCardSpec({ todo, project, snapshot: snap })
    if (!spec) return null
    const normalized = normalizeCardInput(spec, {
      defaultProjectId: todo.projectId || '',
      defaultTodoId: todo.id || '',
      rejectCallerFacts: true,
    })
    const existing = db.findActiveCard({ todoId: todo.id, kind: 'plan' })
    const nowTs = clock()

    if (existing) {
      const sameFacts = existing.facts?.snapshotOfferId === snap.snapshotOfferId
      const sameTitle = existing.title === normalized.title
      const sameBody = existing.body === normalized.body
      const sameActions = JSON.stringify(existing.actions || []) === JSON.stringify(normalized.actions || [])
      const sameEvidence = JSON.stringify(existing.evidence || []) === JSON.stringify(normalized.evidence || [])
      if (trigger === 'document_saved' && sameTitle && sameBody && sameActions && sameEvidence) {
        return { ok: true, card: enrichCardForRead(existing), unchanged: true, revised: false }
      }
      const nextFacts = normalized.evidence.length > 0
        ? buildHostDeliverySnapshotSync(todo, {
            extraCards: [{ id: existing.id, projectId: todo.projectId || '', evidence: normalized.evidence }],
            liveBinding,
            baseDrift,
          })
        : snap
      const revised = db.reviseCard(
        existing.id,
        { ...normalized, facts: nextFacts },
        { actor: 'system', reason: trigger, reopenIfPutAside: true, now: nowTs },
      )
      const enriched = enrichCardForRead(revised)
      if (eventsToEmit) eventsToEmit.push({ type: 'core.card.revised', payload: { card: enriched, trigger } })
      else emit('core.card.revised', { card: enriched, trigger })
      return { ok: true, card: enriched, unchanged: false, revised: true }
    }

    const finalFacts = normalized.evidence.length > 0
      ? buildHostDeliverySnapshotSync(todo, {
          extraCards: [{ id: '__auto_plan__', projectId: todo.projectId || '', evidence: normalized.evidence }],
          liveBinding,
          baseDrift,
        })
      : snap
    const created = db.createCard({
      ...normalized,
      projectId: todo.projectId || '',
      topicId: todo.topicId || '',
      todoId: todo.id,
      authorRole: 'system',
      facts: finalFacts,
      createdAt: nowTs,
    })
    const enriched = enrichCardForRead(created)
    if (eventsToEmit) eventsToEmit.push({ type: 'core.card.created', payload: { card: enriched, trigger } })
    else emit('core.card.created', { card: enriched, trigger })
    return { ok: true, card: enriched, unchanged: false, revised: false }
  }

  async function syncTodoPlanCard(todoId, { trigger = 'plan_ready' } = {}) {
    return syncTodoPlanCardSync(todoId, { trigger })
  }

  /**
   * #255 (OPT-1 Slice 3): One-click Plan Critique on a `plan` card.
   * Human-only, offer_id-guarded, keeps `todo.phase === 'confirm'` and existing execute-plan session intact.
   * Uses a read-only independent reviewer (isolated from builder chat) when runtime + reviewer are available,
   * or falls back to the structured default critique template in the bound topic/card discussion thread.
   */
  async function critiqueCard({
    cardId = '',
    id = '',
    offerId = '',
    offer_id = '',
    focus = '',
    note = '',
    caller = '',
  } = {}) {
    assertCardUserActor(caller, '发起方案批判（Critique）')
    const cid = String(cardId || id || '').trim()
    const offered = String(offerId || offer_id || '').trim()
    if (!offered) throw cardSchemaError('发起方案批判必须携带当前 offerId（防陈旧误点）')
    return withCardTransitionLock(cid, async () => {
      const card = db.getCard(cid)
      if (!card) throw cardNotFoundError(cid)
      if (card.status === 'resolved' || card.status === 'declined') throw cardAlreadyClosedError(card)
      if (card.kind !== 'plan') {
        throw cardSchemaError(`仅 plan 卡片支持一键 Critique（当前卡片类型为 ${card.kind}）`)
      }
      if (card.offerId !== offered) {
        db.transitionCardStatus({
          cardId: cid,
          expectedOfferId: offered,
          fromStatuses: ['open', 'put_aside'],
          toStatus: 'resolved',
          actor: 'user',
          now: clock(),
        })
      }

      const todo = card.todoId ? db.getTodo(card.todoId) : null
      if (!todo) throw Object.assign(new Error(`Todo not found: ${card.todoId}`), { status: 404 })
      const project = db.getProject(todo.projectId)
      const now = clock()
      const cleanFocus = clampText(String(focus || note || '').trim(), 1200)
      const critiquePrompt = buildPlanCritiquePrompt({ todo, card, focus: cleanFocus })

      // Select an independent read-only reviewer (never the builder) if runtime is active.
      let reviewer = null
      if (runtime) {
        const candidate = pickAgentByRole(todo.reviewerAgentId || project?.reviewerAgentId, 'reviewer')
        if (candidate && candidate.role === 'reviewer' && (!todo.agentId || candidate.id !== todo.agentId)) {
          reviewer = candidate
        }
      }

      const topicId = String(card.topicId || todo.topicId || '').trim()
      const threadPrefix = `[card:${card.id} r${Number(card.revision || 1)} · ${card.title}]`

      if (runtime && reviewer) {
        const cooldowns = db.listCooldownsForAgent(reviewer.id)
        const buildModelInfo = resolveTodoBuildModelInfo(todo, project)
        const pick = pickStartConfig({
          agent: reviewer,
          cooldowns,
          quotaSnapshots: db.listQuotaProviders(),
          avoidFamily: buildModelInfo?.family || '',
          nowMs: now,
        })
        const engine = resolveRuntimeEngine(pick.config.harness)
        if (!harnessUpdater.isUpdating(engine)) {
          const session = runtime.createSession({
            title: `Plan Critique #${todo.number}: ${todo.title}`,
            agent: engine,
            cwd: todo.worktreePath || project?.repoPath || workspaceDir,
            modelConfig: pick.config,
            role: 'reviewer',
            readOnly: isReadOnlyAgent(reviewer, pick.config, 'reviewer'),
          })
          const runRes = runtime.run(session.id, critiquePrompt, { modelConfig: pick.config })
          activePlanCritiques.set(session.id, {
            cardId: card.id,
            todoId: todo.id,
            topicId,
            reviewerAgentId: reviewer.id,
            reviewerName: reviewer.name,
            focus: cleanFocus,
            runId: String(runRes?.run_id || ''),
            startedAt: now,
          })
          db.recordCardObservation({
            cardId: card.id,
            eventKind: 'critique_requested',
            actor: 'user',
            payload: { mode: 'reviewer', reviewerAgentId: reviewer.id, reviewerName: reviewer.name, ...(cleanFocus ? { focus: cleanFocus } : {}) },
            at: now,
          })
          db.appendTodoTimeline(todo.id, `已发起独立方案批判（Critique · ${reviewer.name}）${cleanFocus ? `：${cleanFocus}` : ''}`)
          if (topicId) {
            const reqMsg = db.appendTopicMessage(topicId, {
              role: 'user',
              content: `${threadPrefix}\n发起独立方案批判（Critique · 只读审查官 ${reviewer.name}）${cleanFocus ? `：\n${cleanFocus}` : '（使用默认 4 维评审模板）'}`,
              meta: {
                cardId: card.id,
                cardKind: 'plan',
                cardOfferId: card.offerId,
                cardThread: true,
                cardCritique: true,
              },
            })
            emit('core.topic.message', { topicId, message: reqMsg })
          }
          const enriched = enrichCardForRead(db.getCard(card.id) || card)
          emit('core.card.updated', { card: enriched, action: 'critique_requested' })
          return {
            ok: true,
            mode: 'reviewer',
            card: enriched,
            reviewerAgentId: reviewer.id,
            reviewerName: reviewer.name,
            sessionId: session.id,
            critiquePrompt,
          }
        }
      }

      // Fallback path (no independent reviewer or --no-engine): post structured default critique template
      // into the card discussion thread (dispatches topic discussion if runtime exists; persists directly otherwise).
      db.recordCardObservation({
        cardId: card.id,
        eventKind: 'critique_requested',
        actor: 'user',
        payload: { mode: topicId && runtime ? 'topic' : 'template', ...(cleanFocus ? { focus: cleanFocus } : {}) },
        at: now,
      })
      db.appendTodoTimeline(todo.id, `已发起方案批判讨论（Critique 模板）${cleanFocus ? `：${cleanFocus}` : ''}`)
      let mode = 'template'
      if (topicId) {
        const msgContent = `${threadPrefix}\n${critiquePrompt}`
        const msgMeta = {
          cardId: card.id,
          cardKind: 'plan',
          cardOfferId: card.offerId,
          cardThread: true,
          cardCritique: true,
        }
        if (runtime) {
          try {
            await sendTopicMessage({
              topicId,
              content: msgContent,
              meta: msgMeta,
              replyToWaiting: false,
            })
            mode = 'topic'
          } catch (err) {
            log?.warn?.('[core] critiqueCard topic dispatch fallback to persisted template', { topicId, error: String(err?.message || err) })
            const msg = db.appendTopicMessage(topicId, { role: 'user', content: msgContent, meta: msgMeta })
            emit('core.topic.message', { topicId, message: msg })
          }
        } else {
          const msg = db.appendTopicMessage(topicId, { role: 'user', content: msgContent, meta: msgMeta })
          emit('core.topic.message', { topicId, message: msg })
        }
      } else {
        db.appendTodoChat(todo.id, { role: 'user', text: `${threadPrefix}\n${critiquePrompt}`, src: 'critique' })
      }

      const enriched = enrichCardForRead(db.getCard(card.id) || card)
      emit('core.card.updated', { card: enriched, action: 'critique_requested' })
      return {
        ok: true,
        mode,
        card: enriched,
        critiquePrompt,
      }
    })
  }

  function assertCardUserActor(caller, actionLabel = '操作卡片') {
    if (String(caller || '') !== 'user') {
      throw cardForbiddenError(`权限不足：仅人类用户可执行${actionLabel}，Agent 无权代为拍板、暂搁或拒绝`)
    }
  }

  async function withCardTransitionLock(cardId, fn) {
    const cid = String(cardId || '').trim()
    if (!cid) throw cardSchemaError('缺少 cardId')
    if (inFlightCardTransitions.has(cid)) {
      const cur = db.getCard(cid)
      throw cardStaleOfferError({ cardId: cid, expectedOfferId: cur?.offerId || '', revision: cur?.revision || 0 })
    }
    inFlightCardTransitions.add(cid)
    try {
      return await fn()
    } finally {
      inFlightCardTransitions.delete(cid)
    }
  }

  async function putAsideCard({ cardId = '', id = '', offerId = '', offer_id = '', note = '', caller = '' } = {}) {
    assertCardUserActor(caller, '暂搁（Put aside）')
    const cid = String(cardId || id || '').trim()
    const offered = String(offerId || offer_id || '').trim()
    return withCardTransitionLock(cid, async () => {
      const cleanNote = clampText(String(note || '').trim(), 1000)
      const { card, unchanged } = db.transitionCardStatus({
        cardId: cid,
        expectedOfferId: offered,
        fromStatuses: ['open'],
        toStatus: 'put_aside',
        actor: 'user',
        putAsideAt: clock(),
        putAsideNote: cleanNote,
        eventKind: 'put_aside',
        eventPayload: cleanNote ? { note: cleanNote } : {},
      })
      const enriched = enrichCardForRead(card)
      if (!unchanged) emit('core.card.updated', { card: enriched, action: 'put_aside' })
      return { ok: true, card: enriched, unchanged }
    })
  }

  async function reopenCard({ cardId = '', id = '', offerId = '', offer_id = '', caller = '' } = {}) {
    assertCardUserActor(caller, '重新打开暂搁卡片')
    const cid = String(cardId || id || '').trim()
    const offered = String(offerId || offer_id || '').trim()
    return withCardTransitionLock(cid, async () => {
      const { card, unchanged } = db.transitionCardStatus({
        cardId: cid,
        expectedOfferId: offered,
        fromStatuses: ['put_aside'],
        toStatus: 'open',
        actor: 'user',
        putAsideAt: 0,
        putAsideNote: '',
        eventKind: 'reopened',
        eventPayload: {},
      })
      const enriched = enrichCardForRead(card)
      if (!unchanged) emit('core.card.updated', { card: enriched, action: 'reopen' })
      return { ok: true, card: enriched, unchanged }
    })
  }

  async function declineCard({ cardId = '', id = '', offerId = '', offer_id = '', reason = '', note = '', caller = '' } = {}) {
    assertCardUserActor(caller, '拒绝（Decline）')
    const cid = String(cardId || id || '').trim()
    const offered = String(offerId || offer_id || '').trim()
    return withCardTransitionLock(cid, async () => {
      const cleanReason = clampText(String(reason || note || '').trim(), 2000)
      const now = clock()
      const resolution = {
        action: 'decline',
        declinedReason: cleanReason,
        note: clampText(String(note || '').trim(), 2000),
        offerId: offered,
        actor: 'user',
        resolvedAt: now,
      }
      const { card } = db.transitionCardStatus({
        cardId: cid,
        expectedOfferId: offered,
        fromStatuses: ['open', 'put_aside'],
        toStatus: 'declined',
        actor: 'user',
        resolution,
        declinedAt: now,
        putAsideAt: 0,
        eventKind: 'declined',
        eventPayload: { reason: cleanReason },
      })

      let updatedTodo = null
      let updatedTopic = null
      if (card.todoId) {
        const todo = db.getTodo(card.todoId)
        if (todo) {
          const eventText = `用户已拒绝${card.kind === 'delivery' ? '交付' : card.kind === 'plan' ? '方案' : '决策'}卡「${card.title}」${cleanReason ? `：${cleanReason}` : ''}`
          if (card.kind === 'decision' && todo.phase === 'confirm') {
            const nextPhase = (todo.sessionId || todo.worktreePath || (Array.isArray(todo.diffs) && todo.diffs.length))
              ? transitionPhase(todo.phase, 'ANSWER_AT_GATE')
              : transitionPhase(todo.phase, 'CANCEL')
            const declinedQuestion = {
              ...(todo.question || {}),
              answeredAt: now,
              answeredOptionId: '__declined__',
              answeredText: cleanReason ? `已拒绝：${cleanReason}` : '已拒绝',
              declined: true,
              declinedReason: cleanReason,
              offerId: card.offerId,
            }
            updatedTodo = db.updateTodo(todo.id, {
              phase: nextPhase,
              question: declinedQuestion,
              timeline: [...(todo.timeline || []), { at: now, event: eventText }],
            })
            await wakeManagingTopic(updatedTodo, 'card_declined', eventText)
          } else {
            updatedTodo = db.appendTodoTimeline(todo.id, eventText)
          }
        }
      } else if (card.topicId && card.kind === 'decision') {
        const curTopic = db.getTopic(card.topicId)
        if (curTopic) {
          const patch = { waiting: null }
          if (curTopic.brief && (curTopic.brief.waitingOnYou || curTopic.brief.waitingTitle || curTopic.brief.waitingRecommendation || curTopic.brief.waitingOptions?.length)) {
            patch.brief = {
              ...curTopic.brief,
              waitingTitle: '',
              waitingOnYou: '',
              waitingRecommendation: '',
              waitingOptions: [],
            }
          }
          updatedTopic = db.updateTopic(curTopic.id, patch)
          emit('core.topic.updated', { topicId: curTopic.id })
        }
      }

      const enriched = enrichCardForRead(card)
      emit('core.card.declined', { card: enriched })
      return {
        ok: true,
        card: enriched,
        ...(updatedTodo ? { todo: updatedTodo } : {}),
        ...(updatedTopic ? { topic: updatedTopic } : {}),
      }
    })
  }

  async function resolveCard({
    cardId = '',
    id = '',
    offerId = '',
    offer_id = '',
    action = '',
    answers = undefined,
    optionId = '',
    optionIds = undefined,
    customText = '',
    somethingElse = '',
    note = '',
    caller = '',
    humanApproved = false,
    force = false,
    confirmUnreviewed = false,
    dispatchReply = true,
  } = {}) {
    assertCardUserActor(caller, '拍板（Resolve）')
    const cid = String(cardId || id || '').trim()
    const offered = String(offerId || offer_id || '').trim()
    if (!offered) throw cardSchemaError('拍板操作必须携带当前 offerId（防陈旧误点）')
    return withCardTransitionLock(cid, async () => {
      const card = db.getCard(cid)
      if (!card) throw cardNotFoundError(cid)
      if (card.status === 'resolved' || card.status === 'declined') throw cardAlreadyClosedError(card)
      if (card.offerId !== offered) {
        // Record stale_rejected observation atomically before throwing 409 CARD_STALE_OFFER.
        db.transitionCardStatus({
          cardId: cid,
          expectedOfferId: offered,
          fromStatuses: ['open', 'put_aside'],
          toStatus: 'resolved',
          actor: 'user',
        })
      }

      const now = clock()
      const cleanNote = clampText(String(note || '').trim(), 4000)

      if (card.kind === 'decision') {
        const validated = validateDecisionResolution(card, { answers, optionId, optionIds, customText, somethingElse, note: cleanNote })
        const resolution = {
          action: 'resolve',
          answers: validated.answers,
          optionId: validated.primaryOptionId,
          customText: validated.customText,
          note: validated.note,
          formattedText: validated.formattedText,
          offerId: card.offerId,
          actor: 'user',
          resolvedAt: now,
        }

        let updatedTodo = null
        let updatedTopic = null
        if (card.todoId) {
          const todo = db.getTodo(card.todoId)
          if (todo && todo.phase === 'confirm') {
            const ansRes = await answerQuestion({
              todoId: todo.id,
              optionId: validated.primaryOptionId,
              note: cleanNote,
              answers: validated.answers,
              customText: validated.customText,
              formattedText: validated.formattedText,
              offerId: card.offerId,
              caller: 'user',
              humanApproved: Boolean(humanApproved),
              skipCardSync: true,
            })
            updatedTodo = ansRes?.todo || db.getTodo(todo.id)
          }
        }

        const { card: resolved } = db.transitionCardStatus({
          cardId: cid,
          expectedOfferId: offered,
          fromStatuses: ['open', 'put_aside'],
          toStatus: 'resolved',
          actor: 'user',
          resolution,
          resolvedAt: now,
          putAsideAt: 0,
          eventKind: 'resolved',
          eventPayload: { optionId: validated.primaryOptionId, answerCount: validated.answers.length },
        })

        if (!card.todoId && card.topicId) {
          const curTopic = db.getTopic(card.topicId)
          if (curTopic) {
            const patch = { waiting: null }
            if (curTopic.brief && (curTopic.brief.waitingOnYou || curTopic.brief.waitingTitle || curTopic.brief.waitingRecommendation || curTopic.brief.waitingOptions?.length)) {
              patch.brief = {
                ...curTopic.brief,
                waitingTitle: '',
                waitingOnYou: '',
                waitingRecommendation: '',
                waitingOptions: [],
              }
            }
            updatedTopic = db.updateTopic(curTopic.id, patch)
            emit('core.topic.updated', { topicId: curTopic.id })
            if (dispatchReply && runtime && validated.formattedText) {
              try {
                await sendTopicMessage({
                  topicId: curTopic.id,
                  content: `用户决策卡「${card.title}」已拍板：\n${validated.formattedText}`,
                  replyToWaiting: true,
                })
                updatedTopic = db.getTopic(curTopic.id)
              } catch (err) {
                log?.warn?.('[core] resolveCard topic reply dispatch skipped', { topicId: curTopic.id, error: String(err?.message || err) })
              }
            }
          }
        }

        const enriched = enrichCardForRead(resolved)
        emit('core.card.resolved', { card: enriched })
        return {
          ok: true,
          card: enriched,
          resolution,
          ...(updatedTodo ? { todo: updatedTodo } : {}),
          ...(updatedTopic ? { topic: updatedTopic } : {}),
        }
      }

      if (card.kind === 'delivery') {
        const todo = card.todoId ? db.getTodo(card.todoId) : null
        if (!todo) throw Object.assign(new Error(`Todo not found: ${card.todoId}`), { status: 404 })
        const project = db.getProject(todo.projectId)
        const deliveryAction = String(action || 'acknowledge').trim().toLowerCase()
        if (!['confirm_ui', 'approve_merge', 'approve_deploy', 'complete', 'request_changes', 'acknowledge'].includes(deliveryAction)) {
          throw cardSchemaError(`delivery 卡片不支持动作 "${deliveryAction}"`)
        }
        // Recompute host-authoritative snapshot before executing any mutating delivery action:
        // if underlying HEAD/gate/review/diff/evidence drifted since the card was offered, rotate offerId and reject 409!
        let liveSnapshot = null
        if (deliveryAction !== 'acknowledge') {
          liveSnapshot = await buildHostDeliverySnapshotForTodo(todo)
          if (card.facts?.snapshotOfferId && liveSnapshot.snapshotOfferId !== card.facts.snapshotOfferId) {
            const nextSpec = buildAutoDeliveryCardSpec({ todo, project, snapshot: liveSnapshot })
            const nextNormalized = nextSpec
              ? normalizeCardInput(nextSpec, {
                  defaultProjectId: todo.projectId || '',
                  defaultTodoId: todo.id || '',
                  rejectCallerFacts: true,
                })
              : null
            const refreshed = db.reviseCard(
              card.id,
              {
                ...(nextNormalized
                  ? {
                      actions: nextNormalized.actions,
                      ...(card.authorRole === 'system' ? { evidence: nextNormalized.evidence, body: nextNormalized.body } : {}),
                    }
                  : {}),
                facts: liveSnapshot,
              },
              { actor: 'system', reason: 'delivery_facts_drifted', reopenIfPutAside: false, now },
            )
            emit('core.card.revised', { card: enrichCardForRead(refreshed), trigger: 'delivery_facts_drifted' })
            throw cardStaleOfferError({
              cardId: card.id,
              expectedOfferId: refreshed.offerId,
              providedOfferId: offered,
              revision: refreshed.revision,
            })
          }
          // Deploy redline hard guard: never bypass requireHumanForDeploy via approve_merge / complete / confirm_ui!
          if (
            liveSnapshot.deliveryState.deployPending
            && (deliveryAction === 'approve_merge' || deliveryAction === 'complete' || deliveryAction === 'confirm_ui')
          ) {
            throw cardForbiddenError('部署红线未放行：请先点击「批准部署（approve_deploy）」人工放行部署红线，不可直接合入或收口')
          }
        }

        let actionResult = null
        let uiReviewLaunched = false
        if (deliveryAction === 'confirm_ui') {
          if (liveSnapshot.deliveryState.requiresMerge) {
            if (liveSnapshot.testGate.configured && !liveSnapshot.testGate.passed) {
              throw cardSchemaError('测试门禁尚未通过（Skipped 不算通过），拒绝确认 UI 并送审')
            }
            if (liveSnapshot.testGate.headMatchesCurrent === false) {
              throw cardSchemaError('测试门禁对应的提交 SHA 与当前工作树不一致，请重新通过门禁后再确认 UI')
            }
            if (liveSnapshot.diff.worktreeClean === false) {
              throw cardSchemaError('工作树存在未提交改动，请先提交并通过门禁后再确认 UI')
            }
          }
          const confirmedSha = liveSnapshot.diff.headSha || ''
          const confirmedTodo = db.updateTodo(todo.id, {
            uiConfirmedAt: now,
            uiConfirmedSha: confirmedSha,
            timeline: [
              ...(todo.timeline || []),
              {
                at: now,
                event: `用户已确认 UI 改动与渲染截图${confirmedSha ? `（${confirmedSha.slice(0, 8)}）` : ''}${cleanNote ? `：${cleanNote}` : ''}`,
              },
            ],
          })
          emit('core.todo.ui.confirmed', { todo: confirmedTodo, headSha: confirmedSha })
          if (liveSnapshot.deliveryState.requiresMerge && !liveSnapshot.review.approved) {
            const reviewer = pickAgentByRole(confirmedTodo.reviewerAgentId || project?.reviewerAgentId, 'reviewer')
            if (runtime && reviewer && reviewer.role === 'reviewer' && (!confirmedTodo.agentId || reviewer.id !== confirmedTodo.agentId)) {
              actionResult = await runIndependentReview({ todoId: todo.id, caller: 'user' })
              uiReviewLaunched = true
            } else {
              db.appendTodoTimeline(todo.id, 'UI 确认完成，待独立审查官执行只读审查（不会跳过独立审查）')
              await wakeManagingTopic(
                db.getTodo(todo.id) || confirmedTodo,
                'ui_confirmed',
                `用户已确认 UI 改动与截图${cleanNote ? `（${cleanNote}）` : ''}，请调用 run_review 发起独立审查`,
              )
              actionResult = { ok: true, todo: db.getTodo(todo.id) || confirmedTodo }
            }
          } else {
            await wakeManagingTopic(
              confirmedTodo,
              'ui_confirmed',
              `用户已确认 UI 改动与截图${cleanNote ? `（${cleanNote}）` : ''}，可继续推进合入或验收`,
            )
            actionResult = { ok: true, todo: confirmedTodo }
          }
        } else if (deliveryAction === 'approve_merge') {
          actionResult = await mergeBuild({
            todoId: todo.id,
            commitMessage: cleanNote,
            force: Boolean(force),
            caller: 'user',
            confirmUnreviewed: Boolean(confirmUnreviewed),
          })
          if (liveSnapshot?.deliveryState?.uiConfirmPending) {
            const curAfterMerge = db.getTodo(todo.id)
            const confirmedHead = liveSnapshot.diff.headSha || ''
            if (curAfterMerge && (!curAfterMerge.uiConfirmedAt || (confirmedHead && curAfterMerge.uiConfirmedSha !== confirmedHead))) {
              db.updateTodo(todo.id, {
                uiConfirmedAt: now,
                uiConfirmedSha: confirmedHead,
              })
            }
          }
        } else if (deliveryAction === 'approve_deploy') {
          actionResult = await approveDeploy({ todoId: todo.id, note: cleanNote })
        } else if (deliveryAction === 'complete') {
          actionResult = await completeTodo({ todoId: todo.id, caller: 'user', force: Boolean(force) })
          if (liveSnapshot?.deliveryState?.uiConfirmPending) {
            const curAfterComplete = db.getTodo(todo.id)
            if (curAfterComplete && !curAfterComplete.uiConfirmedAt) {
              db.updateTodo(todo.id, { uiConfirmedAt: now })
            }
          }
        } else if (deliveryAction === 'request_changes') {
          actionResult = await requestChanges({ todoId: todo.id, note: cleanNote, caller: 'user', humanApproved: Boolean(humanApproved) })
        } else {
          db.appendTodoTimeline(todo.id, `用户已确认交付卡「${card.title}」${cleanNote ? `：${cleanNote}` : ''}`)
        }

        const resolution = {
          action: deliveryAction,
          note: cleanNote,
          offerId: card.offerId,
          actor: 'user',
          resolvedAt: now,
          ...(deliveryAction === 'confirm_ui' ? { reviewLaunched: uiReviewLaunched } : {}),
        }
        const { card: resolved } = db.transitionCardStatus({
          cardId: cid,
          expectedOfferId: offered,
          fromStatuses: ['open', 'put_aside'],
          toStatus: 'resolved',
          actor: 'user',
          resolution,
          resolvedAt: now,
          putAsideAt: 0,
          eventKind: 'resolved',
          eventPayload: { action: deliveryAction, ...(deliveryAction === 'confirm_ui' ? { reviewLaunched: uiReviewLaunched } : {}) },
          now,
        })
        const enriched = enrichCardForRead(resolved)
        emit('core.card.resolved', { card: enriched })
        if (deliveryAction === 'approve_deploy') {
          const afterDeployTodo = db.getTodo(todo.id)
          if (afterDeployTodo && afterDeployTodo.phase === 'review') {
            try {
              await syncTodoDeliveryCard(afterDeployTodo.id, { trigger: 'deploy_approved_followup' })
            } catch (err) {
              log?.warn?.('[core] post-deploy follow-up delivery card skipped', { todoId: todo.id, error: String(err?.message || err) })
            }
          }
          if (afterDeployTodo && !isTerminalPhase(afterDeployTodo.phase)) {
            await wakeManagingTopic(
              afterDeployTodo,
              'deploy_approved',
              `用户已人工放行部署红线${cleanNote ? `（${cleanNote}）` : ''}，可按流程继续推进`,
            )
          }
        }
        return {
          ok: true,
          card: enriched,
          resolution,
          todo: db.getTodo(todo.id) || actionResult?.todo,
        }
      }

      if (card.kind === 'plan') {
        const todo = card.todoId ? db.getTodo(card.todoId) : null
        if (!todo) throw Object.assign(new Error(`Todo not found: ${card.todoId}`), { status: 404 })
        const planAction = String(action || 'confirm_plan').trim().toLowerCase()
        if (!['confirm_plan', 'request_changes', 'acknowledge'].includes(planAction)) {
          throw cardSchemaError(`plan 卡片不支持动作 "${planAction}"`)
        }
        let actionResult = null
        if (planAction === 'confirm_plan') {
          actionResult = await confirmPlan({ todoId: todo.id, note: cleanNote, caller: 'user', humanApproved: Boolean(humanApproved) })
        } else if (planAction === 'request_changes') {
          actionResult = await requestChanges({ todoId: todo.id, note: cleanNote, caller: 'user', humanApproved: Boolean(humanApproved) })
        }
        const resolution = { action: planAction, note: cleanNote, offerId: card.offerId, actor: 'user', resolvedAt: now }
        const { card: resolved } = db.transitionCardStatus({
          cardId: cid,
          expectedOfferId: offered,
          fromStatuses: ['open', 'put_aside'],
          toStatus: 'resolved',
          actor: 'user',
          resolution,
          resolvedAt: now,
          putAsideAt: 0,
          eventKind: 'resolved',
          eventPayload: { action: planAction },
        })
        const enriched = enrichCardForRead(resolved)
        emit('core.card.resolved', { card: enriched })
        return { ok: true, card: enriched, resolution, todo: actionResult?.todo || db.getTodo(todo.id) }
      }

      // note card: acknowledge/resolve
      const resolution = { action: 'acknowledge', note: cleanNote, offerId: card.offerId, actor: 'user', resolvedAt: now }
      const { card: resolved } = db.transitionCardStatus({
        cardId: cid,
        expectedOfferId: offered,
        fromStatuses: ['open', 'put_aside'],
        toStatus: 'resolved',
        actor: 'user',
        resolution,
        resolvedAt: now,
        putAsideAt: 0,
        eventKind: 'resolved',
        eventPayload: { action: 'acknowledge' },
      })
      const enriched = enrichCardForRead(resolved)
      emit('core.card.resolved', { card: enriched })
      return { ok: true, card: enriched, resolution }
    })
  }

  async function askUser({
    todoId = '',
    topicId = '',
    title = '需要决策',
    why = '',
    summary = '',
    body = '',
    recommendation = '',
    options = [],
    questions = undefined,
    evidence = undefined,
    risk = undefined,
    cardId = '',
    lifecycleId = '',
    caller = 'system',
    callerAgentId = '',
    callerSessionId = '',
    facts = undefined,
    ...rest
  } = {}) {
    if (!todoId && !topicId) {
      throw new Error('ask_user 必须提供 todo_id 或 topic_id')
    }
    const targetTodo = todoId ? db.getTodo(todoId) : null
    if (todoId && !targetTodo) throw new Error(`Todo not found: ${todoId}`)
    const targetTopic = !todoId && topicId ? db.getTopic(topicId) : null
    if (!todoId && topicId && !targetTopic) throw new Error(`Topic not found: ${topicId}`)

    const targetProjectId = String(targetTodo?.projectId || targetTopic?.projectId || '')
    const normalized = normalizeCardInput({
      kind: 'decision',
      title: String(title || '').trim() || '需要决策',
      why: why || summary,
      body,
      recommendation,
      options: questions === undefined ? options : undefined,
      questions,
      evidence,
      risk,
      facts,
      ...rest,
    }, { defaultProjectId: targetProjectId, defaultTodoId: targetTodo?.id || '', rejectCallerFacts: true })

    // Persist or revise the linked declarative decision card (keeps lifecycleId, rotates offerId on revision).
    // Explicit cardId / lifecycleId MUST exist, match kind=decision, and match exact target todo/topic & project binding (never fall back!).
    const explicitCardId = String(cardId || '').trim()
    const explicitLifecycleId = String(lifecycleId || '').trim()
    let existingCard = null
    if (explicitCardId || explicitLifecycleId) {
      const byCard = explicitCardId ? db.getCard(explicitCardId) : null
      const byLifecycle = explicitLifecycleId ? db.getCardByLifecycleId(explicitLifecycleId) : null
      if (explicitCardId && !byCard) {
        throw cardNotFoundError(explicitCardId)
      }
      if (explicitLifecycleId && !byLifecycle) {
        throw cardNotFoundError(explicitLifecycleId)
      }
      if (byCard && byLifecycle && byCard.id !== byLifecycle.id) {
        throw cardSchemaError('cardId 与 lifecycleId 指向不同卡片')
      }
      existingCard = byCard || byLifecycle
      if (existingCard.kind !== 'decision') {
        throw cardForbiddenError(`ask_user 仅可修订 decision 卡片（目标卡片类型为 ${existingCard.kind}）`)
      }
      if (targetTodo) {
        if (existingCard.todoId !== targetTodo.id) {
          throw cardForbiddenError('禁止跨任务卡或跨目标修订已有决策卡')
        }
        if (String(existingCard.projectId || '') !== targetProjectId) {
          throw cardForbiddenError('禁止跨项目修订已有决策卡')
        }
      } else {
        if (existingCard.todoId || existingCard.topicId !== targetTopic.id) {
          throw cardForbiddenError('禁止跨话题或跨任务卡修订已有决策卡')
        }
        if (String(existingCard.projectId || '') !== targetProjectId) {
          throw cardForbiddenError('禁止跨项目修订已有决策卡')
        }
      }
    } else {
      existingCard = db.findActiveCard({
        todoId: targetTodo?.id || '',
        topicId: targetTodo ? '' : (targetTopic?.id || ''),
        kind: 'decision',
      })
    }

    const askScope = {
      projectId: targetProjectId,
      topicId: targetTodo ? (targetTodo.topicId || '') : targetTopic.id,
      todoId: targetTodo?.id || '',
    }
    assertCardEvidenceScope(
      normalized.evidence,
      askScope,
      { excludeCardId: existingCard?.id || '' },
    )

    const targetProject = targetProjectId ? db.getProject(targetProjectId) : null
    const autoVisualImages = discoverCardAutoVisualImages({
      todo: targetTodo,
      project: targetProject,
      evidence: normalized.evidence,
      scope: askScope,
      excludeCardId: existingCard?.id || '',
    })
    if (autoVisualImages.length > 0) {
      const mergedEv = mergeAutoVisualEvidence(normalized.evidence, autoVisualImages)
      if (mergedEv.length !== normalized.evidence.length) {
        normalized.evidence = normalizeCardEvidence(mergedEv, {
          defaultProjectId: targetProjectId,
          defaultTodoId: targetTodo?.id || '',
        })
      }
    }

    if (targetTodo) {
      assertStopConfirmed(targetTodo)
      const nextPhase = targetTodo.phase === 'confirm' ? 'confirm' : transitionPhase(targetTodo.phase, 'ASK_QUESTION')
      const card = existingCard
        ? db.reviseCard(existingCard.id, normalized, { actor: String(caller || 'system'), reason: 'ask_user' })
        : db.createCard({
            ...normalized,
            projectId: targetTodo.projectId || '',
            topicId: targetTodo.topicId || '',
            todoId: targetTodo.id,
            authorRole: String(caller || 'system'),
            authorAgentId: String(callerAgentId || targetTodo.agentId || ''),
            authorSessionId: String(callerSessionId || ''),
          })
      const askedAt = Math.max(clock(), Number(targetTodo.question?.askedAt || 0) + 1)
      const question = buildCompatQuestionFromCard(card, { askedAt })
      // Suspend any active build/review/gate tracking so an in-flight settle cannot overwrite `confirm`.
      const gateEntry = activeGates.get(targetTodo.id)
      if (gateEntry) {
        gateEntry.ac.abort()
        activeGates.delete(targetTodo.id)
      }
      const activeBeforeAsk = activeBuilds.get(targetTodo.id) || settlingBuildMeta.get(targetTodo.id) || null
      const activeReviewBeforeAsk = activeReviews.get(targetTodo.id) || null
      const staleMid = activeBeforeAsk ? discardStaleMidRunQueue(targetTodo.id, activeBeforeAsk, activeBeforeAsk.runId) : null
      activeBuilds.delete(targetTodo.id)
      activeReviews.delete(targetTodo.id)
      forgetStall(targetTodo.id)
      if (activeBeforeAsk) recordSupersededCardRun(activeBeforeAsk, targetTodo.id, { stage: 'build', supersededByAskUser: true })
      if (activeReviewBeforeAsk) recordSupersededCardRun(activeReviewBeforeAsk, targetTodo.id, { stage: 'review', supersededByAskUser: true })
      const updated = db.updateTodo(targetTodo.id, {
        phase: nextPhase,
        question,
        timeline: [
          ...(targetTodo.timeline || []),
          { at: Date.now(), event: `等待用户决策：${normalized.title}` },
          ...(staleMid ? [{ at: clock(), event: staleMid.timelineEvent }] : []),
        ],
      })
      const enrichedCard = enrichCardForRead(card)
      emit('core.todo.question', { todo: updated, question, card: enrichedCard })
      const askDetail = `${normalized.title}${normalized.summary ? ` — ${normalized.summary}` : ''}`
      await wakeManagingTopic(updated, 'ask_user', staleMid ? `${askDetail}\n${staleMid.wakeNote}` : askDetail)
      await drainTodoQueue()
      return { ok: true, todo: updated, card: enrichedCard }
    }

    const card = existingCard
      ? db.reviseCard(existingCard.id, normalized, { actor: String(caller || 'system'), reason: 'ask_user' })
      : db.createCard({
          ...normalized,
          projectId: targetTopic.projectId || '',
          topicId: targetTopic.id,
          todoId: '',
          authorRole: String(caller || 'system'),
          authorAgentId: String(callerAgentId || ''),
          authorSessionId: String(callerSessionId || ''),
        })
    const askedAt = Math.max(clock(), Number(targetTopic.waiting?.askedAt || 0) + 1)
    const question = buildCompatQuestionFromCard(card, { askedAt })
    const updated = db.updateTopic(targetTopic.id, { waiting: question })
    const enrichedCard = enrichCardForRead(card)
    emit('core.topic.waiting', { topic: updated, question, card: enrichedCard })
    return { ok: true, topic: updated, card: enrichedCard }
  }

  async function confirmPlan({ todoId, note = '', caller = 'user', humanApproved = false }) {
    const found = db.getTodo(todoId)
    if (!found) throw new Error(`Todo not found: ${todoId}`)
    assertStopConfirmed(found)
    const todo = enforceQuotaBlock(found, { automatic: caller !== 'user' }) // #75
    const project = executionProject(todo, { resume: true })
    const redline = assertDeployRedline(todo, project, { caller, humanApproved })
    const { config: buildConfig } = resolveTodoBuildConfig(todo, project)
    const nextPhase = transitionPhase(todo.phase, 'CONFIRM_PLAN')
    const willRun = Boolean(todo.sessionId && runtime)
    const admitted = !willRun || hasBuildSlot(todo.id)
    const updated = db.updateTodo(todo.id, {
      phase: admitted ? nextPhase : 'queued',
      plan: { ...(todo.plan || {}), confirmedAt: Date.now(), note },
      ...(redline.newlyApproved ? { deployApprovedAt: redline.approvedAt } : {}),
      ...(todo.sessionId && runtime ? { modelState: resetModelStateForTurn(todo, buildConfig) } : {}),
      timeline: [
        ...(todo.timeline || []),
        ...(redline.newlyApproved ? [{ at: redline.approvedAt, event: '用户已人工放行部署红线' }] : []),
        { at: Date.now(), event: `已确认方案${note ? `：${note}` : ''}` },
      ],
    })
    settleSupersededCardsForTodo(todo.id, { kinds: ['plan'], via: 'confirm_plan', actor: caller })
    if (willRun) {
      const prompt = `方案已确认，请按方案执行并验证测试。${note ? `\n补充说明：${note}` : ''}`
      if (!admitted) return { ok: true, ...(await queueResume(updated, { reason: '确认方案', prompt })) }
      await launchOrFallbackResume({ todo: updated, project, buildConfig, prompt, fallbackReason: '确认方案', previousPhase: todo.phase })
    }
    return { ok: true, todo: db.getTodo(todo.id) }
  }

  async function answerQuestion({
    todoId,
    optionId = '',
    optionIds = undefined,
    note = '',
    answers = undefined,
    customText = '',
    somethingElse = '',
    formattedText = '',
    offerId = '',
    caller = 'user',
    humanApproved = false,
    skipCardSync = false,
  }) {
    const found = db.getTodo(todoId)
    if (!found) throw new Error(`Todo not found: ${todoId}`)
    assertStopConfirmed(found)
    const activeCard = found.question?.cardId
      ? db.getCard(found.question.cardId)
      : db.findActiveCard({ todoId: found.id, kind: 'decision' })
    const extendedCard = Boolean(activeCard && isExtendedDecisionCard(activeCard))
    const providedOffer = String(offerId || '').trim()
    const cleanCustomText = String(customText || somethingElse || '').trim()

    // #248: Extended / multi-question decision cards MUST validate current offerId and all answers
    // BEFORE any todo mutation or execution resume. Only legacy single-question cards keep no-offer compatibility.
    if (extendedCard) {
      if (activeCard.status === 'resolved' || activeCard.status === 'declined') {
        throw cardAlreadyClosedError(activeCard)
      }
      if (!providedOffer) {
        throw cardSchemaError('扩展/多题决策卡答复必须携带当前 offerId（防陈旧误点）')
      }
      if (activeCard.offerId !== providedOffer) {
        db.transitionCardStatus({
          cardId: activeCard.id,
          expectedOfferId: providedOffer,
          fromStatuses: ['open', 'put_aside'],
          toStatus: 'resolved',
          actor: caller,
        })
      }
    } else if (providedOffer) {
      const expectedOffer = activeCard?.offerId || found.question?.offerId || ''
      if (expectedOffer && expectedOffer !== providedOffer) {
        if (activeCard) {
          db.transitionCardStatus({
            cardId: activeCard.id,
            expectedOfferId: providedOffer,
            fromStatuses: ['open', 'put_aside'],
            toStatus: 'resolved',
            actor: caller,
          })
        }
        throw cardStaleOfferError({
          cardId: activeCard?.id || '',
          expectedOfferId: expectedOffer,
          providedOfferId: providedOffer,
          revision: activeCard?.revision || found.question?.revision || 0,
        })
      }
    }

    let resolvedOptionId = String(optionId || '')
    let resolvedAnswers = Array.isArray(answers) ? answers : undefined
    let answerText = formattedText || [resolvedOptionId ? `选择: ${resolvedOptionId}` : '', cleanCustomText, note].filter(Boolean).join('；')
    if (extendedCard) {
      const validated = validateDecisionResolution(activeCard, {
        answers,
        optionId,
        optionIds,
        customText: cleanCustomText,
        note,
      })
      resolvedOptionId = validated.primaryOptionId
      resolvedAnswers = validated.answers
      answerText = validated.formattedText
    } else if (!formattedText && (answers !== undefined || cleanCustomText || (Array.isArray(optionIds) && optionIds.length > 0)) && activeCard) {
      const validated = validateDecisionResolution(activeCard, {
        answers,
        optionId,
        optionIds,
        customText: cleanCustomText,
        note,
      })
      resolvedOptionId = validated.primaryOptionId
      resolvedAnswers = validated.answers
      answerText = validated.formattedText
    } else if (!formattedText && activeCard && resolvedOptionId) {
      const firstOpts = Array.isArray(activeCard.questions?.[0]?.options) ? activeCard.questions[0].options : []
      const isGateAction = found.review?.verdict === 'CHANGES_REQUESTED' && (resolvedOptionId === 'review' || resolvedOptionId === 'continue')
      if (firstOpts.length > 0 && !isGateAction && !firstOpts.some(o => o.id === resolvedOptionId)) {
        throw cardSchemaError(`选项 "${resolvedOptionId}" 不存在（可选：${firstOpts.map(o => o.id).join(', ')}）`)
      }
    }

    const todo = enforceQuotaBlock(found, { automatic: caller !== 'user' }) // #75
    const project = executionProject(todo, { resume: true })
    const redline = assertDeployRedline(todo, project, { caller, humanApproved })
    const { config: buildConfig } = resolveTodoBuildConfig(todo, project)
    const answeredAt = Date.now()
    const answered = {
      ...(todo.question || {}),
      answeredAt,
      answeredOptionId: resolvedOptionId,
      answeredText: answerText,
      ...(resolvedAnswers ? { answers: resolvedAnswers } : {}),
      ...(cleanCustomText ? { customText: cleanCustomText } : {}),
    }
    const takeover = resolvedOptionId === 'review' && todo.review?.verdict === 'CHANGES_REQUESTED'
    const nextPhase = transitionPhase(todo.phase, takeover ? 'ANSWER_AT_GATE' : 'ANSWER_QUESTION')
    if (takeover) {
      const row = db.getTodoQueueItem(todo.id)
      if (row?.resume?.keepPhase) holdBuildForRetry(todo, { dispatchId: row.dispatchId || reviewDispatchId(todo) })
    }
    const rework = resolvedOptionId === 'continue' && todo.review?.verdict === 'CHANGES_REQUESTED'
    const willRun = Boolean(!takeover && runtime && (todo.sessionId || (rework && db.getTodoQueueItem(todo.id)?.status === 'held')))
    const admitted = !willRun || hasBuildSlot(todo.id)

    if (!skipCardSync && activeCard && extendedCard) {
      db.transitionCardStatus({
        cardId: activeCard.id,
        expectedOfferId: providedOffer,
        allowMissingOffer: false,
        fromStatuses: ['open', 'put_aside'],
        toStatus: 'resolved',
        actor: caller,
        resolution: {
          action: 'resolve',
          optionId: resolvedOptionId,
          ...(resolvedAnswers ? { answers: resolvedAnswers } : {}),
          ...(cleanCustomText ? { customText: cleanCustomText } : {}),
          note,
          formattedText: answerText,
          offerId: activeCard.offerId,
          actor: caller,
          resolvedAt: answeredAt,
        },
        resolvedAt: answeredAt,
        putAsideAt: 0,
        eventKind: 'resolved',
        eventPayload: { via: 'answer_question', optionId: resolvedOptionId, answerCount: resolvedAnswers?.length || 0 },
      })
    }

    const updated = db.updateTodo(todo.id, {
      phase: admitted ? nextPhase : 'queued',
      question: answered,
      ...(redline.newlyApproved ? { deployApprovedAt: redline.approvedAt } : {}),
      ...(willRun && todo.sessionId ? { modelState: resetModelStateForTurn(todo, buildConfig) } : {}),
      timeline: [
        ...(todo.timeline || []),
        ...(redline.newlyApproved ? [{ at: redline.approvedAt, event: '用户已人工放行部署红线' }] : []),
        { at: answeredAt, event: `用户已答复：${answerText || '继续执行'}` },
      ],
    })
    if (!skipCardSync && activeCard && !extendedCard && (activeCard.status === 'open' || activeCard.status === 'put_aside')) {
      try {
        db.transitionCardStatus({
          cardId: activeCard.id,
          expectedOfferId: providedOffer || activeCard.offerId,
          allowMissingOffer: !providedOffer,
          fromStatuses: ['open', 'put_aside'],
          toStatus: 'resolved',
          actor: caller,
          resolution: {
            action: 'resolve',
            optionId: resolvedOptionId,
            ...(resolvedAnswers ? { answers: resolvedAnswers } : {}),
            ...(cleanCustomText ? { customText: cleanCustomText } : {}),
            note,
            formattedText: answerText,
            offerId: activeCard.offerId,
            actor: caller,
            resolvedAt: answeredAt,
          },
          resolvedAt: answeredAt,
          putAsideAt: 0,
          eventKind: 'resolved',
          eventPayload: { via: 'answer_question', optionId: resolvedOptionId },
        })
      } catch (err) {
        log?.warn?.('[core] answerQuestion card sync skipped', { cardId: activeCard.id, error: String(err?.message || err) })
      }
    }
    if (willRun) {
      const prompt = `用户决策回复：${answerText || '请继续执行。'}`
      if (!admitted) return { ok: true, ...(await queueResume(updated, { reason: '答复决策', prompt, rework })) }
      await launchOrFallbackResume({ todo: updated, project, buildConfig, prompt, fallbackReason: '答复决策', previousPhase: todo.phase })
    }
    return { ok: true, todo: db.getTodo(todo.id) || updated }
  }

  async function requestChanges({ todoId, note = '', caller = 'user', humanApproved = false }) {
    const found = db.getTodo(todoId)
    if (!found) throw new Error(`Todo not found: ${todoId}`)
    assertStopConfirmed(found)
    const todo = enforceQuotaBlock(found, { automatic: caller !== 'user' }) // #75
    const project = executionProject(todo, { resume: true })
    const redline = assertDeployRedline(todo, project, { caller, humanApproved })
    const { config: buildConfig } = resolveTodoBuildConfig(todo, project)
    if (todo.phase === 'merging' || inFlightMerges.has(todo.id)) {
      throw Object.assign(new Error('任务卡正在合入主分支，无法退回修改'), { status: 409 })
    }
    if (todo.phase !== 'building') {
      transitionPhase(todo.phase, 'REQUEST_CHANGES')
    }
    const willRun = Boolean(runtime && (todo.sessionId || db.getTodoQueueItem(todo.id)?.status === 'held'))
    assertNotCancelling(todo.id)
    const pendingReview = activeReviews.get(todo.id)
    if (pendingReview) await stopReviewForReplacement(todo.id, pendingReview)
    if (shuttingDown) return { cancelled: true }
    // If a build is actively running on this card, stop it cleanly before launching rework (never clobber activeBuilds.runId).
    const activeBuild = activeBuilds.get(todo.id)
    let heldBuildReservation = false
    try {
      if (activeBuild && runtime && !reservingBuilds.has(todo.id)) {
        reservingBuilds.add(todo.id)
        heldBuildReservation = true
        markWatchdogStopping(activeBuild.sessionId, 'build', todo.id, activeBuild.dispatchId)
        try {
          const stopped = await stopStalledSession(activeBuild.sessionId)
          if (stopped.ok && activeBuilds.get(todo.id)?.dispatchId === activeBuild.dispatchId) {
            activeBuilds.delete(todo.id)
            forgetStall(todo.id)
            recordSupersededCardRun(activeBuild, todo.id, { stage: 'build', supersededByRework: true })
            const staleMid = db.getTodoQueueItem(todo.id)
            if (staleMid?.resume && (staleMid.resume.queuedDuringDispatchId === activeBuild.dispatchId || (activeBuild.runId && staleMid.resume.queuedDuringRunId === activeBuild.runId))) {
              db.removeTodoFromQueue(todo.id)
              db.appendTodoTimeline(todo.id, supersededResumeEvent(staleMid, '被退回修改取代'))
            }
          }
        } finally {
          clearWatchdogStopping(activeBuild.sessionId, activeBuild.dispatchId)
          reservingBuilds.delete(todo.id)
        }
      }
      let reworkBaseDrift = null
      if (willRun && todo.worktreePath && !isWorkspaceProject(project) && existsSync(todo.worktreePath) && !reservingBuilds.has(todo.id)) {
        reservingBuilds.add(todo.id)
        heldBuildReservation = true
        try {
          reworkBaseDrift = await readTodoBaseDrift(todo, project)
        } finally {
          reservingBuilds.delete(todo.id)
        }
        if (shuttingDown) return { cancelled: true }
      }
      const latestRaw = db.getTodo(todo.id)
      if (!latestRaw) throw new Error(`Todo not found: ${todoId}`)
      assertAdhocAgentUnchanged(todo, latestRaw.agentId)
      const latestTodo = enforceQuotaBlock(latestRaw, { automatic: caller !== 'user' })
      if (latestTodo.phase === 'merging' || inFlightMerges.has(todo.id) || isTerminalPhase(latestTodo.phase)) {
        throw Object.assign(new Error(`任务卡已进入 ${latestTodo.phase} 状态，无法继续退回修改`), { status: 409 })
      }
      const nextPhase = latestTodo.phase === 'building'
        ? 'building'
        : (canTransition(latestTodo.phase, 'REQUEST_CHANGES')
            ? transitionPhase(latestTodo.phase, 'REQUEST_CHANGES')
            : transitionPhase(latestTodo.phase, 'START_BUILD'))
      const buildOrMergeBusy = isBuildOrMergeBusy(todo.id)
      const admitted = !willRun || hasBuildSlot(todo.id)
      // Only build/merge occupancy keeps current phase; review-side settlingRuns/reservingReviews must still
      // transition to `queued` and clear `reviewSha` immediately so settleReviewRun's isCurrentReview() aborts
      // (preventing autoMergeAfterReview / quota-count / fallback relaunch) and runIndependentReview aborts.
      const keepPhase = !admitted && buildOrMergeBusy
      const preserveGitUiConfirm = isMergeRequiredTodo(latestTodo, project)
      const changePatch = {
        ...(admitted ? { phase: nextPhase, reviewSha: '' } : (!keepPhase ? { phase: 'queued', reviewSha: '' } : {})),
        progress: '',
        progressUpdatedAt: 0,
        // #262: On git-repo cards, keep uiConfirmedAt/uiConfirmedSha across rework so non-UI edits
        // (tests/prompts/docs/evidence/backend) do not force duplicate UI confirmation when opt-in
        // `requireUiConfirm` is enabled; git diff against uiConfirmedSha re-triggers only if UI files change.
        ...(!preserveGitUiConfirm ? { uiConfirmedAt: 0, uiConfirmedSha: '' } : {}),
        reworkCount: Number(latestTodo.reworkCount || 0) + 1,
        ...(redline.newlyApproved ? { deployApprovedAt: redline.approvedAt } : {}),
        ...(latestTodo.sessionId && runtime && !buildOrMergeBusy ? { modelState: resetModelStateForTurn(latestTodo, buildConfig) } : {}),
        timeline: [
          ...(latestTodo.timeline || []),
          ...(redline.newlyApproved ? [{ at: redline.approvedAt, event: '用户已人工放行部署红线' }] : []),
          { at: Date.now(), event: `要求返工：${note || '请按意见修改'}` },
          ...(reworkBaseDrift?.notice ? [{ at: Date.now(), event: reworkBaseDrift.notice }] : []),
        ],
      }
      const updated = db.updateTodo(todo.id, changePatch)
      settleSupersededCardsForTodo(todo.id, { kinds: ['delivery', 'plan'], via: 'request_changes', actor: caller })
      if (willRun) {
        const prompt = buildFollowUpPrompt({ todo: updated, project, trigger: '返工', queued: !admitted, note, testGate: updated.testGate, review: updated.review, baseDrift: reworkBaseDrift })
        if (!admitted) return { ok: true, ...(await queueResume(updated, { reason: '要求返工', prompt, keepPhase, rework: true })) }
        await launchOrFallbackResume({ todo: updated, project, buildConfig, prompt, fallbackReason: '要求返工', previousPhase: latestTodo.phase })
      }
      return { ok: true, todo: db.getTodo(todo.id) || updated }
    } finally {
      if (heldBuildReservation && !activeBuilds.has(todo.id) && !reservingBuilds.has(todo.id) && db.listTodoQueue().length > 0) {
        await drainTodoQueue().catch(() => {})
      }
    }
  }

  async function messageTodo({ todoId, note = '', caller = 'user', humanApproved = false, interrupt = false }) {
    const found = db.getTodo(todoId)
    if (!found) throw new Error(`Todo not found: ${todoId}`)
    if (found.phase === 'confirm' || !isCardBusy(todoId)) assertStopConfirmed(found)
    const todo = enforceQuotaBlock(found, { automatic: caller !== 'user' }) // #75
    if (!note.trim()) throw new Error('指令内容不能为空')
    const project = executionProject(todo, { resume: true })
    const redline = assertDeployRedline(todo, project, { caller, humanApproved })
    const { config: buildConfig } = resolveTodoBuildConfig(todo, project)
    assertNotCancelling(todo.id)
    db.appendTodoChat(todo.id, { role: 'user', text: materializeRunText(todo, note) })
    const preparation = [...(preparingRuns.get(todo.id) || [])].find(entry => entry.kind === 'build')
    const queuedRow = db.getTodoQueueItem(todo.id)
    const replying = todo.phase === 'confirm' && todo.question && runtime && queuedRow?.status !== 'held'
    if (preparation && queuedRow?.dispatchId !== preparation.dispatchId) throw new Error('任务派发已变更，请重新发送指令')
    const waitingStart = queuedRow && ((!todo.sessionId && !queuedRow.resume) || queuedRow.status === 'held')
    if (preparation || waitingStart || (replying && (!todo.sessionId || !hasBuildSlot(todo.id)))) {
      // A reply queues the next turn, even while the previous one settles. Held retries only collect notes.
      const admission = replying ? { phase: transitionPhase(todo.phase, 'ENQUEUE'), question: null } : {}
      if (redline.newlyApproved) admission.deployApprovedAt = redline.approvedAt
      const reason = replying ? '续聊指令' : (todo.sessionId ? '重试前补充指令' : '首次派发前补充指令')
      return { ok: true, ...(await queueResume(todo, { reason, prompt: note, admission })) }
    }
    if ((todo.sessionId || activeReviews.has(todo.id)) && runtime) {
      const isCleanCompletionState = row => Boolean(
        row
        && (
          (row.phase === 'review' && row.deliverable?.delivered !== false)
          || row.phase === 'confirm'
          || row.phase === 'reviewing'
          || row.phase === 'merging'
          || isTerminalPhase(row.phase)
        ),
      )
      const activeBuild = activeBuilds.get(todo.id)
      let stopUnconfirmedError = ''
      let heldBuildReservation = false
      try {
        // Explicit mid-run interrupt steering: safely stop the wrong in-flight turn (suppressing synthetic stop)
        // and redirect immediately in the same slot. If the original turn genuinely reached clean completion before
        // stop landed, back off instead of launching a redundant Round 2; if it failed/rejected, continue delivering.
        if (interrupt && activeBuild && !reservingBuilds.has(todo.id)) {
          reservingBuilds.add(todo.id)
          heldBuildReservation = true
          markWatchdogStopping(activeBuild.sessionId, 'build', todo.id, activeBuild.dispatchId)
          let interruptedOk = false
          let interruptedStaleLine = []
          let interruptBaseDrift = null
          try {
            const stopped = await stopStalledSession(activeBuild.sessionId)
            if (stopped.ok) {
              const stillActive = activeBuilds.get(todo.id)
              const curAfterStop = db.getTodo(todo.id)
              if (!curAfterStop) throw new Error(`Todo not found: ${todo.id}`)
              if (!stillActive || stillActive.dispatchId !== activeBuild.dispatchId || curAfterStop.phase !== 'building') {
                if (isCleanCompletionState(curAfterStop)) {
                  db.appendTodoTimeline(todo.id, '试图打断当前构建送达纠偏，但原回合已抢先完成，已放弃自动打断以避免重复执行')
                  return { ok: true, interrupted: false, supersededByCompletion: true, todo: db.getTodo(todo.id) || curAfterStop }
                }
                // Otherwise the turn failed, was cancelled, had deliverable rejected, or entered gate settling:
                // fall through with fresh DB state so the urgent instruction is delivered or safely queued.
              } else {
                activeBuilds.delete(todo.id)
                forgetStall(todo.id)
                recordSupersededCardRun(activeBuild, todo.id, { stage: 'build', interruptedForSteer: true })
                const staleRow = db.getTodoQueueItem(todo.id)
                interruptedStaleLine = staleRow?.resume ? [{ at: clock(), event: supersededResumeEvent(staleRow, '被即时打断纠偏取代') }] : []
                if (staleRow?.resume) db.removeTodoFromQueue(todo.id)
                interruptBaseDrift = await readTodoBaseDrift(curAfterStop, project)
                interruptedOk = true
              }
            } else {
              stopUnconfirmedError = String(stopped.error || '宿主未确认已停止')
            }
          } finally {
            clearWatchdogStopping(activeBuild.sessionId, activeBuild.dispatchId)
            reservingBuilds.delete(todo.id)
          }
          if (interruptedOk) {
            const latest = db.getTodo(todo.id) || todo
            assertAdhocAgentUnchanged(todo, latest.agentId)
            const canRunNow = hasBuildSlot(latest.id)
            const updatedAfterInterrupt = db.updateTodo(todo.id, {
              ...(canRunNow ? { modelState: resetModelStateForTurn(latest, buildConfig) } : { phase: 'queued', reviewSha: '' }),
              ...(redline.newlyApproved ? { deployApprovedAt: redline.approvedAt } : {}),
              timeline: [
                ...(latest.timeline || []),
                ...(redline.newlyApproved ? [{ at: redline.approvedAt, event: '用户已人工放行部署红线' }] : []),
                ...interruptedStaleLine,
                {
                  at: clock(),
                  event: canRunNow
                    ? `已打断当前构建回合，立即送达${caller === 'chief' ? '总管' : '用户'}纠偏指令`
                    : `已打断当前构建回合，因当前受并发/依赖/额度暂停限制，${caller === 'chief' ? '总管' : '用户'}纠偏指令已转入排队等待继续`,
                },
                ...(interruptBaseDrift?.notice ? [{ at: clock(), event: interruptBaseDrift.notice }] : []),
              ],
            })
            if (!canRunNow) {
              const queuedRes = await queueResume(updatedAfterInterrupt, { reason: '打断并纠偏', prompt: note, keepPhase: false })
              return {
                ok: true,
                interrupted: true,
                queued: Boolean(queuedRes?.queued),
                runId: '',
                sessionId: latest.sessionId,
                todo: queuedRes?.todo || db.getTodo(todo.id),
              }
            }
            const promptWithDrift = interruptBaseDrift?.notice ? `${note}\n\n### 基准分支状态提示\n${interruptBaseDrift.notice}` : note
            const launched = await launchOrFallbackResume({
              todo: updatedAfterInterrupt,
              project,
              buildConfig,
              prompt: promptWithDrift,
              fallbackReason: '打断并纠偏',
              previousPhase: latest.phase,
            })
            return {
              ok: true,
              interrupted: true,
              queued: Boolean(launched?.queued),
              runId: launched?.runId || '',
              sessionId: launched?.sessionId || latest.sessionId,
              todo: db.getTodo(todo.id),
            }
          }
        }

        // Always re-read fresh todo after any await (e.g. stopStalledSession) so stale snapshots never corrupt phase/timeline.
        const curRaw = db.getTodo(todo.id)
        if (!curRaw) throw new Error(`Todo not found: ${todo.id}`)
        if (stopUnconfirmedError && isCleanCompletionState(curRaw)) {
          db.appendTodoTimeline(todo.id, '试图打断当前构建但宿主超时期间原回合已抢先完成，已放弃自动打断以避免重复执行')
          return { ok: true, interrupted: false, supersededByCompletion: true, todo: db.getTodo(todo.id) || curRaw }
        }
        assertAdhocAgentUnchanged(todo, curRaw.agentId)
        const curTodo = enforceQuotaBlock(curRaw, { automatic: caller !== 'user' })
        const toBuilding = curTodo.phase !== 'building' && canTransition(curTodo.phase, 'START_BUILD')
        if (!hasBuildSlot(curTodo.id)) {
          const busy = isCardBusy(curTodo.id)
          const curActiveBuild = activeBuilds.get(curTodo.id)
          const settlingMeta = (!curActiveBuild && curTodo.phase === 'building' && settlingBuildMeta.has(curTodo.id))
            ? settlingBuildMeta.get(curTodo.id)
            : null
          // Active LLM turns tag both user & chief messages as mid-run; during post-reply gate settling,
          // tag Chief messages as mid-run (Chief hasn't seen build_completed yet) while keeping explicit user follow-ups runnable.
          const midRunMeta = curActiveBuild || activeReviews.get(curTodo.id) || (caller === 'chief' ? settlingMeta : null)
          // A card that is already active/busy or would not change phase waits in place without mutating phase/reviewSha/modelState.
          const keepPhase = !toBuilding || busy
          const parkPatch = {
            ...(toBuilding && !keepPhase ? { phase: 'queued' } : {}),
            ...(!busy ? { modelState: resetModelStateForTurn(curTodo, buildConfig) } : {}),
            ...(redline.newlyApproved ? { deployApprovedAt: redline.approvedAt } : {}),
            ...(redline.newlyApproved ? { timeline: [...(curTodo.timeline || []), { at: redline.approvedAt, event: '用户已人工放行部署红线' }] } : {}),
          }
          const parked = Object.keys(parkPatch).length ? db.updateTodo(curTodo.id, parkPatch) : curTodo
          const queuedRes = await queueResume(parked, {
            reason: midRunMeta ? '运行中纠偏/补充指令' : '续聊指令',
            prompt: note,
            keepPhase,
            queuedDuringRunId: midRunMeta?.runId || '',
            queuedDuringDispatchId: midRunMeta?.dispatchId || '',
            queuedAt: midRunMeta ? clock() : 0,
            caller,
          })
          return {
            ok: true,
            ...queuedRes,
            ...(stopUnconfirmedError ? { interrupted: false, stopUnconfirmed: true, stopError: stopUnconfirmedError } : {}),
          }
        }
        let resumeBaseDrift = null
        if (curTodo.worktreePath && !isWorkspaceProject(project) && existsSync(curTodo.worktreePath) && !reservingBuilds.has(curTodo.id)) {
          reservingBuilds.add(curTodo.id)
          heldBuildReservation = true
          try {
            resumeBaseDrift = await readTodoBaseDrift(curTodo, project)
          } finally {
            reservingBuilds.delete(curTodo.id)
          }
          if (shuttingDown || disposed) return { ok: true, todo: db.getTodo(todo.id) }
        }
        const refreshedTodo = db.getTodo(curTodo.id) || curTodo
        const refreshedToBuilding = refreshedTodo.phase !== 'building' && canTransition(refreshedTodo.phase, 'START_BUILD')
        const launchPatch = {
          modelState: resetModelStateForTurn(refreshedTodo, buildConfig),
          ...(refreshedToBuilding ? { phase: transitionPhase(refreshedTodo.phase, 'START_BUILD'), reviewSha: '' } : {}),
          ...(refreshedTodo.phase === 'confirm' ? { question: null } : {}),
          ...(redline.newlyApproved ? { deployApprovedAt: redline.approvedAt } : {}),
          ...((redline.newlyApproved || resumeBaseDrift?.notice)
            ? {
                timeline: [
                  ...(refreshedTodo.timeline || []),
                  ...(redline.newlyApproved ? [{ at: redline.approvedAt, event: '用户已人工放行部署红线' }] : []),
                  ...(resumeBaseDrift?.notice ? [{ at: clock(), event: resumeBaseDrift.notice }] : []),
                ],
              }
            : {}),
        }
        const updated = db.updateTodo(curTodo.id, launchPatch)
        if (refreshedTodo.phase === 'confirm') {
          settleSupersededCardsForTodo(curTodo.id, { kinds: ['decision'], via: 'message_todo', actor: caller })
        }
        const promptWithDrift = resumeBaseDrift?.notice ? `${note}\n\n### 基准分支状态提示\n${resumeBaseDrift.notice}` : note
        await launchOrFallbackResume({ todo: updated, project, buildConfig, prompt: promptWithDrift, fallbackReason: '续聊指令', previousPhase: refreshedTodo.phase })
      } finally {
        if (heldBuildReservation && !activeBuilds.has(todo.id) && !reservingBuilds.has(todo.id) && db.listTodoQueue().length > 0) {
          await drainTodoQueue().catch(() => {})
        }
      }
    } else if (redline.newlyApproved) {
      db.updateTodo(todo.id, {
        deployApprovedAt: redline.approvedAt,
        timeline: [...(todo.timeline || []), { at: redline.approvedAt, event: '用户已人工放行部署红线' }],
      })
    }
    return { ok: true, todo: db.getTodo(todo.id) }
  }

  // discard is refused for cards that have no build to cancel (done/closed) and for a card in its merge:
  // a removed worktree half-way through would leave the main repository mid-merge. Nothing is touched.
  function discardRefusal(todo) {
    const untouched = '，未删除任何工作树或分支'
    if (todo.phase === 'done') return `任务卡已完成，没有可取消的构建，拒绝丢弃工作树${untouched}`
    if (todo.phase === 'closed') return `任务卡已关闭，没有可取消的构建，拒绝丢弃工作树${untouched}`
    if (todo.phase === 'merging' || inFlightMerges.has(todo.id)) return `任务卡正在合入主分支，合入结束后再丢弃工作树${untouched}`
    return ''
  }

  async function cancelBuild({ todoId, discard = false, reason = '', drain = true, recordSuperseded = true }) {
    assertNotCancelling(todoId)
    cancellingTodos.add(todoId)
    let result
    try {
      result = await stopAndResetTodo({ todoId, discard, reason, recordSuperseded })
    } finally {
      cancellingTodos.delete(todoId)
    }
    if (drain) await drainTodoQueue()
    return result
  }

  async function stopAndResetTodo({ todoId, discard, reason, recordSuperseded = true }) {
    if (discard && hasPendingTodoOutbox(todoId)) {
      await flushPendingTodoOutbox({ todoId, drainAfter: false })
    }
    function readCancellableTodo() {
      const todo = db.getTodo(todoId)
      if (!todo) throw new Error(`Todo not found: ${todoId}`)
      const refusal = discard && discardRefusal(todo)
      if (refusal) throw new Error(refusal)
      return todo
    }
    let todo = readCancellableTodo()
    const pending = preparingRuns.get(todoId)
    if (pending?.size) {
      const entries = [...pending]
      for (const entry of entries) entry.cancelled = true
      await Promise.all(entries.map(entry => entry.done))
      todo = readCancellableTodo()
    }
    // Retain ownership and the build slot until the adapter acknowledges cancellation. On refusal
    // the original run, its queued instructions and its terminal event must still be handled.
    for (const [kind, owners] of [['build', activeBuilds], ['review', activeReviews]]) {
      const run = owners.get(todo.id)
      if (!run?.sessionId) continue
      markWatchdogStopping(run.sessionId, kind, todo.id, run.dispatchId)
      try {
        const stopped = await stopStalledSession(run.sessionId)
        if (!stopped.ok) throw new Error(stopped.error || '引擎未确认停止')
        if (owners.get(todo.id) !== run) throw new Error('取消期间任务状态已变化，请刷新后重试')
        if (discard && isSessionUnsettled(run.sessionId)) throw new Error('引擎尚未退出，工作树已保留，请稍后再试')
      } finally {
        clearWatchdogStopping(run.sessionId, run.dispatchId)
      }
      todo = readCancellableTodo()
    }
    // Detached prompts have no dispatch to suppress, but need the same bounded stop confirmation.
    for (const sid of new Set([todo.sessionId, todo.reviewSessionId])) {
      if (!sid || activeBuilds.get(todo.id)?.sessionId === sid || activeReviews.get(todo.id)?.sessionId === sid) continue
      if (!runtime?.isRunning?.(sid) && !runtime?.pendingCancellation?.(sid)) continue
      const stopped = await stopStalledSession(sid)
      if (!stopped.ok) throw new Error(stopped.error || '引擎未确认停止')
      todo = readCancellableTodo()
    }
    if (pendingCardStop(todo)) throw new Error('引擎尚未确认停止，已保留任务卡和工作树')
    const activeGate = activeGates.get(todo.id)
    if (activeGate) {
      activeGate.ac.abort()
      activeGates.delete(todo.id)
    }
    const cancelledBuildRun = activeBuilds.get(todo.id) || null
    const cancelledReviewRun = activeReviews.get(todo.id) || null
    activeBuilds.delete(todo.id)
    activeReviews.delete(todo.id)
    forgetStall(todo.id)
    if (recordSuperseded && cancelledBuildRun) recordSupersededCardRun(cancelledBuildRun, todo.id, { stage: 'build', cancelled: true, discard })
    if (recordSuperseded && cancelledReviewRun) recordSupersededCardRun(cancelledReviewRun, todo.id, { stage: 'review', cancelled: true, discard })
    db.removeTodoFromQueue(todo.id)
    const nextPhase = canTransition(todo.phase, 'CANCEL') ? transitionPhase(todo.phase, 'CANCEL') : todo.phase
    // Same boundary as deleteTodoSafely: only this kernel's worktrees are removed, only merged branches deleted.
    let report = null
    const clear = {}
    if (discard) {
      report = { removed: [], skipped: [], keptBranches: [], failed: [] }
      if (todo.worktreePath) {
        const project = db.getProject(todo.projectId)
        try {
          const res = project?.repoPath
            ? await removeWorktree({ repoPath: project.repoPath, worktreePath: todo.worktreePath, branchName: todo.branchName, deleteBranch: 'merged', allowedRoot: worktreesRoot })
            : { worktreeRemoved: false, branchDeleted: false }
          if (res.skipped) {
            report.skipped.push({ todoId: todo.id, path: todo.worktreePath, reason: res.reason })
            if (todo.branchName) report.keptBranches.push(todo.branchName)
          } else {
            if (res.worktreeRemoved) {
              report.removed.push({ todoId: todo.id, path: todo.worktreePath, branch: todo.branchName, branchDeleted: res.branchDeleted })
              clear.worktreePath = ''
            } else {
              report.failed.push({ todoId: todo.id, path: todo.worktreePath, error: project?.repoPath ? '工作树目录仍存在' : '项目未配置仓库路径' })
            }
            if (todo.branchName && !res.branchDeleted) report.keptBranches.push(todo.branchName)
            if (res.branchDeleted || !todo.branchName) Object.assign(clear, { branchName: '', diffs: [], diffStat: {} })
          }
        } catch (err) {
          report.failed.push({ todoId: todo.id, path: todo.worktreePath, error: String(err?.message || err) })
        }
      }
    }
    const discardNote = !report ? ''
      : report.skipped.length ? `；工作树不在本内核目录内，已跳过清理（${report.skipped[0].reason}），目录与分支原样保留`
        : report.failed.length ? `；工作树清理失败：${report.failed[0].error}`
          : report.keptBranches.length ? `；分支 ${report.keptBranches[0]} 含未合并提交，已保留`
            : ''
    const updated = db.updateTodo(todo.id, {
      phase: nextPhase,
      progress: '',
      progressUpdatedAt: 0,
      ...clear,
      timeline: [...(todo.timeline || []), { at: Date.now(), event: (reason || (report?.removed.length ? '已取消构建并清理工作树' : '已取消构建')) + discardNote }],
    })
    settleSupersededCardsForTodo(todo.id, { kinds: ['delivery', 'plan', 'decision'], via: discard ? 'todo_discarded' : 'todo_cancelled', actor: 'system' })
    hygieneService.scheduleCard(todo, discard ? 'discarded' : 'cancelled')
    return { ok: true, todo: updated, ...(report ? { discard: report } : {}) }
  }

  const PROJECT_ACTIVE_PHASES = new Set(['queued', 'building', 'reviewing', 'merging'])
  const needsStopBeforeDelete = todo => PROJECT_ACTIVE_PHASES.has(todo.phase) || preparingRuns.has(todo.id)
    || activeBuilds.has(todo.id) || activeReviews.has(todo.id) || pendingCardStop(todo)

  const isMergeRequiredTodo = (todo, project) =>
    !isWorkspaceProject(project) && (isCodeKind(todo.kind) || Boolean(todo.worktreePath) || Boolean(todo.branchName))

  const canonicalRepoKey = repoPath => {
    const abs = resolve(String(repoPath || ''))
    try { return realpathSync(abs) } catch { return abs }
  }

  // Card finalization (merge or complete) and Git repository locks, acquired before the first await.
  const inFlightMerges = new Set()
  const inFlightRepoMerges = new Set()
  // Replaced or deleted card session IDs remain permanently classified as retired worker sessions in this process.
  const retiredCardSessions = new Set()
  function retireCardSession(sid, rt = runtime) {
    const clean = String(sid || '').trim()
    if (!clean) return
    retiredCardSessions.add(clean)
    try { rt?.remove?.(clean) } catch {}
  }
  // How long deleting a card waits for its stopped engine sessions to actually end before going on.
  const TODO_DELETE_STOP_WAIT_MS = 10 * 1000

  async function waitSessionsEnded(sessionIds, timeoutMs) {
    if (!runtime || sessionIds.length === 0) return true
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (!sessionIds.some(sid => runtime.isRunning(sid))) return true
      if (Date.now() >= deadline) return false
      await new Promise(r => setTimeout(r, 50))
    }
  }

  /**
   * todo-action delete. In order:
   * 1) a card whose merge is running right now is refused (the merge writes the user's base branch; a removed
   *    worktree half-way through would leave the main repository mid-merge);
   * 2) a queued/building/reviewing (or stale merging) card is stopped through cancelBuild: terminal phase +
   *    timeline 「任务卡被删除，运行已停止」, then the engine sessions are awaited (TODO_DELETE_STOP_WAIT_MS);
   * 3) its worktree is removed only when it lies under this kernel's worktreesRoot (removeWorktree
   *    allowedRoot); the branch is deleted only when already merged (`git branch -d`); outside paths are
   *    skipped untouched. Failures are reported and do not block the deletion;
   * 4) deleteTodoCascade clears all 8 todo_id tables: deletes its own rows (+ orphaned attachments), detaches documents, approved memories and usage.
   */
  async function deleteTodoSafely({ todoId, reason = '' }) {
    const todo = db.getTodo(todoId)
    if (!todo) throw new Error(`Todo not found: ${todoId}`)
    if (inFlightMerges.has(todo.id)) {
      throw new Error('任务卡正在合入主分支，合入结束后再删除')
    }
    const stopped = []
    if (needsStopBeforeDelete(todo)) {
      const sessionIds = [...new Set([
        activeBuilds.get(todo.id)?.sessionId,
        activeReviews.get(todo.id)?.sessionId,
        todo.sessionId, todo.reviewSessionId,
      ].filter(Boolean))]
      try {
        const res = await cancelBuild({ todoId: todo.id, reason: clampText(String(reason || '').trim(), 200) ? `任务卡被删除（${clampText(String(reason || '').trim(), 200)}），运行已停止` : '任务卡被删除，运行已停止', drain: false })
        const ended = await waitSessionsEnded(sessionIds, TODO_DELETE_STOP_WAIT_MS)
        stopped.push({
          todoId: todo.id, number: todo.number, fromPhase: todo.phase, toPhase: res.todo?.phase || '', sessionIds,
          ok: ended, ...(ended ? {} : { error: `引擎会话 ${TODO_DELETE_STOP_WAIT_MS / 1000} 秒内未结束` }),
        })
      } catch (err) {
        stopped.push({ todoId: todo.id, number: todo.number, fromPhase: todo.phase, sessionIds, ok: false, error: String(err?.message || err) })
      }
    }

    if (stopped.some(s => !s.ok)) throw new Error('引擎未确认停止，已保留任务卡和工作树')
    const worktrees = { removed: [], skipped: [], keptBranches: [], failed: [] }
    const cur = db.getTodo(todo.id) || todo
    if (cur.worktreePath) {
      const project = db.getProject(cur.projectId)
      try {
        const res = project?.repoPath
          ? await removeWorktree({ repoPath: project.repoPath, worktreePath: cur.worktreePath, branchName: cur.branchName, deleteBranch: 'merged', allowedRoot: worktreesRoot })
          : { worktreeRemoved: false, branchDeleted: false }
        if (res.skipped) {
          worktrees.skipped.push({ todoId: cur.id, path: cur.worktreePath, reason: res.reason })
          if (cur.branchName) worktrees.keptBranches.push(cur.branchName)
        } else {
          if (res.worktreeRemoved) worktrees.removed.push({ todoId: cur.id, path: cur.worktreePath, branch: cur.branchName, branchDeleted: res.branchDeleted })
          else worktrees.failed.push({ todoId: cur.id, path: cur.worktreePath, error: project?.repoPath ? '工作树目录仍存在' : '项目未配置仓库路径' })
          if (cur.branchName && !res.branchDeleted) worktrees.keptBranches.push(cur.branchName)
        }
      } catch (err) {
        worktrees.failed.push({ todoId: cur.id, path: cur.worktreePath, error: String(err?.message || err) })
      }
    }

    const latestBeforeDelete = db.getTodo(todo.id)
    const sidsToRetire = new Set([
      todo.sessionId,
      todo.reviewSessionId,
      cur.sessionId,
      cur.reviewSessionId,
      latestBeforeDelete?.sessionId,
      latestBeforeDelete?.reviewSessionId,
      activeBuilds.get(todo.id)?.sessionId,
      activeReviews.get(todo.id)?.sessionId,
    ].filter(Boolean))
    forgetStall(todo.id)
    const gateEntry = activeGates.get(todo.id)
    if (gateEntry) {
      gateEntry.ac.abort()
      activeGates.delete(todo.id)
    }
    activeBuilds.delete(todo.id)
    activeReviews.delete(todo.id)
    const result = db.deleteTodoCascade(todo.id)
    if (result.deleted) {
      hygieneService.scheduleCard(cur, 'deleted')
      removeWorkspaceBaseline({ dataDir, todoId: todo.id })
      try { runtime?.removeTodoOutbox?.(todo.id) } catch {}
      for (const sid of sidsToRetire) {
        retireCardSession(sid)
      }
    }
    emit('core.todo.deleted', { todoId: todo.id, stopped: stopped.length })
    await drainTodoQueue().catch(() => {})
    return { ...result, todoId: todo.id, number: todo.number, title: todo.title, stopped, worktrees }
  }

  /**
   * delete-project. With `dryRun` only previews (read-only counts, nothing is stopped or deleted). Otherwise:
   * 1) stop every queued/building/reviewing/merging card through cancelBuild (terminal phase + timeline reason)
   *    and stop the project's running topic turns;
   * 2) remove each card's worktree (branch deleted only when already merged, `git branch -d`);
   *    a failure is reported and does not block the deletion;
   * 3) delete the project's rows in all 8 project_id tables in one transaction.
   * The repository on disk is never touched.
   */
  async function deleteProjectSafely({ projectId, dryRun = false }) {
    const pid = String(projectId || '')
    const project = db.getProject(pid)
    if (project?.systemKey && !dryRun) throw new Error('系统项目不可删除')
    const preview = db.countProjectCascade(pid)
    if (dryRun || !project) {
      return { deleted: false, dryRun: Boolean(dryRun), preview }
    }

    const todos = db.listTodos({ projectId: pid, includeArchived: true })
    // #130: an unconfirmed stop on any session of the project (a topic's chief or executor session, a card's build or
    // review session) keeps the whole project, checked before anything is stopped or deleted: removing the rows first
    // and swallowing a refused runtime.remove() would drop the record and the only way back to it. Checked again once
    // the runs below are stopped, before any worktree or row is removed.
    const assertNothingHeld = () => {
      for (const topic of db.listTopics({ projectId: pid, includeArchived: true })) {
        const why = topicRemovalBlock(topic)
        if (why) throw Object.assign(new Error(`话题「${topic.title}」${why}，已保留项目、会话和工作树`), { status: 409 })
      }
      const heldCard = db.listTodos({ projectId: pid, includeArchived: true })
        .find(t => [t.sessionId, t.reviewSessionId].some(sid => sid && runtime?.pendingCancellation?.(sid)))
      if (heldCard) {
        throw Object.assign(new Error(`任务卡 #${heldCard.number} 的上一回合尚未确认停止，已保留项目、会话和工作树，请先在任务卡上「确认已停止」`), { status: 409 })
      }
    }
    assertNothingHeld()
    // Queued cards first so no cancel can pull another card of this project out of the queue.
    const active = todos
      .filter(needsStopBeforeDelete)
      .sort((a, b) => (a.phase === 'queued' ? 0 : 1) - (b.phase === 'queued' ? 0 : 1))
    const stopped = []
    for (const t of active) {
      try {
        const res = await cancelBuild({ todoId: t.id, reason: '项目被移除，构建已停止', drain: false, recordSuperseded: false })
        stopped.push({ todoId: t.id, number: t.number, fromPhase: t.phase, toPhase: res.todo?.phase || '', ok: true })
      } catch (err) {
        stopped.push({ todoId: t.id, number: t.number, fromPhase: t.phase, ok: false, error: String(err?.message || err) })
      }
    }

    if (stopped.some(s => !s.ok)) throw new Error('引擎未确认停止，已保留项目和工作树')
    const projectTopics = db.listTopics({ projectId: pid, includeArchived: true })
    const stoppedTopics = []
    for (const topic of projectTopics) {
      if (!activeTopicRuns.has(topic.id) && !stoppingTopics.has(topic.id) && !topic.running) continue
      try {
        await stopTopicRun(topic.id)
        stoppedTopics.push({ topicId: topic.id, ok: true })
      } catch (err) {
        stoppedTopics.push({ topicId: topic.id, ok: false, error: String(err?.message || err) })
      }
    }

    if (stoppedTopics.some(s => !s.ok)) throw new Error('话题未确认停止，已保留项目、会话和工作树')
    assertNothingHeld()
    // Only worktrees under this kernel's own worktreesRoot are removed; a card whose worktreePath points elsewhere
    // (e.g. migrated from the legacy plugin) is skipped untouched, its branch included.
    const worktrees = { removed: [], skipped: [], keptBranches: [], failed: [] }
    for (const t of todos) {
      const cur = db.getTodo(t.id) || t
      if (!cur.worktreePath) continue
      try {
        const res = project.repoPath
          ? await removeWorktree({ repoPath: project.repoPath, worktreePath: cur.worktreePath, branchName: cur.branchName, deleteBranch: 'merged', allowedRoot: worktreesRoot })
          : { worktreeRemoved: false, branchDeleted: false }
        if (res.skipped) {
          worktrees.skipped.push({ todoId: cur.id, path: cur.worktreePath, reason: res.reason })
          if (cur.branchName) worktrees.keptBranches.push(cur.branchName)
          continue
        }
        if (res.worktreeRemoved) worktrees.removed.push({ todoId: cur.id, path: cur.worktreePath, branch: cur.branchName, branchDeleted: res.branchDeleted })
        else worktrees.failed.push({ todoId: cur.id, path: cur.worktreePath, error: project.repoPath ? '工作树目录仍存在' : '项目未配置仓库路径' })
        if (cur.branchName && !res.branchDeleted) worktrees.keptBranches.push(cur.branchName)
      } catch (err) {
        worktrees.failed.push({ todoId: cur.id, path: cur.worktreePath, error: String(err?.message || err) })
      }
    }

    const allTodosById = new Map([...todos, ...db.listTodos({ projectId: pid, includeArchived: true })].map(t => [t.id, t]))
    const cardSidsToRetire = new Set()
    for (const t of [...todos, ...allTodosById.values()]) {
      if (t.sessionId) cardSidsToRetire.add(t.sessionId)
      if (t.reviewSessionId) cardSidsToRetire.add(t.reviewSessionId)
      const abSid = activeBuilds.get(t.id)?.sessionId
      const arSid = activeReviews.get(t.id)?.sessionId
      if (abSid) cardSidsToRetire.add(abSid)
      if (arSid) cardSidsToRetire.add(arSid)
      forgetStall(t.id)
      activeBuilds.delete(t.id)
      activeReviews.delete(t.id)
    }
    const topicSidsToRemove = new Set(
      [...projectTopics, ...db.listTopics({ projectId: pid, includeArchived: true })].map(tp => tp.sessionId).filter(Boolean),
    )
    const result = db.deleteProjectCascade(pid)
    if (result.deleted) {
      for (const [todoId, t] of allTodosById) {
        hygieneService.scheduleCard(t, 'project-deleted')
        removeWorkspaceBaseline({ dataDir, todoId })
        try { runtime?.removeTodoOutbox?.(todoId) } catch {}
      }
      for (const sid of cardSidsToRetire) {
        retireCardSession(sid)
      }
      for (const sid of topicSidsToRemove) {
        try { runtime?.remove?.(sid) } catch {}
      }
    }
    emit('core.project.deleted', { projectId: pid, stopped: stopped.length })
    await drainTodoQueue().catch(() => {})
    return { ...result, preview, stopped, stoppedTopics, worktrees }
  }

  async function deleteTopicSafely({ topicId }) {
    const tid = String(topicId || '')
    const cur = db.getTopic(tid)
    if (cur && (cur.running || activeTopicRuns.has(cur.id))) {
      throw Object.assign(new Error('话题正在运行，停止或结束后再删除'), { status: 409 })
    }
    // #130: checked before the rows go; a refused runtime.remove() afterwards would lose the topic and the record.
    const blocked = cur ? topicRemovalBlock(cur) : ''
    if (blocked) throw Object.assign(new Error(`话题${blocked}，已保留话题和会话`), { status: 409 })
    const res = db.deleteTopic(tid)
    if (res.deleted && cur) {
      for (const sid of [cur.sessionId, ...Object.values(cur.executorSessions)].filter(Boolean)) {
        try { runtime?.remove?.(sid) } catch {}
      }
    }
    return res
  }

  function completeTodo(input) {
    return withTodoFinalization(input, completeTodoLocked)
  }

  function completeTodoLocked(todo, { acceptanceResults = [], caller = 'user', force = false }) {
    const project = db.getProject(todo.projectId)
    if (isDeployKind(todo.kind) && project?.requireHumanForDeploy !== false && caller !== 'user' && !todo.deployApprovedAt) {
      throw new Error('部署类任务必须由用户放行（部署红线）：总管不得直接标记完成')
    }
    // #51: completion is not a substitute for merge. A code card (code kind, or a worktree / branch on record:
    // migrated cards' kind may be wrong) without a mergeCommitSha leaves only through merge_build, which holds
    // the test gate, the independent review and the merge check. Only an explicit user force (todo-action
    // complete with force:true) may skip it; the Chief's MCP path never passes force and is refused even if it did.
    // #60: a workspace project's card has nothing to merge, so completing it is its delivery.
    const codeCard = isMergeRequiredTodo(todo, project)
    const unmergedCode = codeCard && !todo.mergeCommitSha
    const userForced = unmergedCode && force === true && caller === 'user'
    if (unmergedCode && !userForced) {
      throw Object.assign(
        new Error(`#${todo.number} 代码卡尚未合入主分支，不能用完成代替合入；请用 merge_build（不再需要的改动请 cancel_build 或关闭卡片）。本次标记完成没有执行。`),
        { code: 'COMPLETE_REFUSED', status: 409 },
      )
    }
    assertCanCloseTodo(todo, { force: force === true && caller === 'user', ownsFinalization: true })
    if (!force && todo.deliverable && todo.deliverable.delivered === false) {
      throw new Error(`任务卡文本交付尚未通过充分性判定（${todo.deliverable.reason || 'undelivered'}），拒绝标记完成`)
    }
    const nextPhase = transitionPhase(todo.phase, 'COMPLETE')
    const updated = finishTodo(todo.id, {
      phase: nextPhase,
      ...(acceptanceResults.length ? { acceptance: acceptanceResults } : {}),
      timeline: [
        ...(todo.timeline || []),
        { at: Date.now(), event: userForced ? '已标记任务完成（用户显式强制：代码卡未合入主分支）' : '已标记任务完成' },
      ],
    }, {
      eventKind: 'completed',
      summary: userForced ? '用户强制标记完成（未合入）' : '标记完成',
      actor: caller,
    })
    unlockDependentTodos(updated)
    hygieneService.scheduleCard(todo, 'completed')
    settleSupersededCardsForTodo(updated.id, { kinds: ['delivery', 'plan', 'decision'], via: 'todo_completed', actor: caller })
    emit('core.todo.completed', { todo: updated })
    return { ok: true, todo: updated }
  }

  async function closeTodo({ todoId, force = false, caller = 'user' }) {
    const todo = db.getTodo(todoId)
    if (!todo) throw new Error(`Todo not found: ${todoId}`)
    assertCanCloseTodo(todo, { force: force === true && caller === 'user' })
    const nextPhase = transitionPhase(todo.phase, 'CLOSE')
    const updated = db.updateTodo(todo.id, {
      phase: nextPhase,
      timeline: [...(todo.timeline || []), { at: Date.now(), event: '已关闭任务卡' }],
    })
    recordTodoJournal(updated, {
      eventKind: 'closed',
      finalStatus: 'closed',
      summary: '关闭任务卡',
      actor: caller,
      idempotencyKey: `${updated.id}:closed:${updated.updatedAt}`,
    })
    settleSupersededCardsForTodo(updated.id, { kinds: ['delivery', 'plan', 'decision'], via: 'todo_closed', actor: caller })
    hygieneService.scheduleCard(todo, 'closed')
    return { ok: true, todo: updated }
  }

  async function reopenTodo({ todoId }) {
    const todo = db.getTodo(todoId)
    if (!todo) throw new Error(`Todo not found: ${todoId}`)
    const nextPhase = transitionPhase(todo.phase, 'REOPEN')
    const updated = db.updateTodo(todo.id, {
      phase: nextPhase, question: null,
      uiConfirmedAt: 0, uiConfirmedSha: '',
      lastError: '',
      timeline: [...(todo.timeline || []), { at: Date.now(), event: '重新打开任务卡' }],
    })
    settleSupersededCardsForTodo(updated.id, { kinds: ['delivery', 'plan', 'decision'], via: 'todo_reopened', actor: 'user' })
    return { ok: true, todo: updated }
  }

  async function refreshTodoDiff({ todoId }) {
    const todo = db.getTodo(todoId)
    if (!todo) throw new Error(`Todo not found: ${todoId}`)
    const project = executionProject(todo, { create: false })
    if (isWorkspaceProject(project)) {
      // #60: workspace evidence = file manifest diff against the build-start baseline (no git diff).
      const snap = captureWorkspaceDelivery({ dataDir, todoId: todo.id, dir: project.repoPath })
      db.updateTodo(todo.id, { diffs: snap.diffs, diffStat: snap.diffStat })
      return { todoId: todo.id, ...snap }
    }
    if (!todo.worktreePath) return { todoId: todo.id, diffs: todo.diffs || [], diffStat: todo.diffStat || {} }
    const snap = await captureWorktreeSnapshot({
      repoPath: project?.repoPath || '',
      worktreePath: todo.worktreePath,
      baseBranch: todo.baseBranch || project?.defaultBranch || 'main',
      baseSha: todo.baseSha,
    })
    db.updateTodo(todo.id, { diffs: snap.diffs, diffStat: snap.diffStat })
    return { todoId: todo.id, ...snap }
  }

  function resolveFailureDiagnosis(data, errText) {
    if (data && typeof data === 'object' && typeof data.remedy === 'string' && data.remedy.trim()) {
      return {
        code: String(data.error_code || data.errorCode || 'unknown'),
        remedy: data.remedy.trim(),
        matchedRuleId: String(data.matched_rule_id || data.matchedRuleId || ''),
      }
    }
    const rawCode = data?.error_code ?? data?.errorCode ?? data?.code
    return classifyHarnessFailure(rawCode !== undefined ? { code: rawCode, message: errText } : errText)
  }

  // #91: bounded ground-truth probe for wrapped failures (src/core/failover.mjs createWrappedFailureProber).
  const wrappedFailureProber = createWrappedFailureProber({
    ...wrappedFailureProbe,
    clock,
    probe: typeof quotaExhaustionProbe === 'function'
      ? quotaExhaustionProbe
      : ({ agent }) => quotaExhaustionFromProviders({
        agent, providers: db.listQuotaProviders(), defaults: DEFAULT_QUOTA_PROVIDERS,
        probeAll: list => probeAllQuotaProviders(list, quotaProbeOptions()),
      }),
  })

  // #91: resolveFailureDiagnosis + the bounded probe. Returns { failure, probe } (probe = trace or null). A trace
  // is left on the card timeline (todoId) and as a kernel event; the failure is only replaced on 'exhausted'.
  async function diagnoseRunFailure(data, errText, agent, { todoId = '', topicId = '' } = {}) {
    const res = await wrappedFailureProber.run({ failure: resolveFailureDiagnosis(data, errText), agent })
    if (res.probe) {
      const p = res.probe
      const verdict = p.outcome === 'exhausted' ? `判定额度耗尽，改记 provider_quota_exceeded（原 ${p.originalCode}）`
        : p.outcome === 'skipped-limit' ? '未探测（超出探测上限）'
          : `保持原错误 ${p.originalCode}`
      const line = `失败兜底额度探测（${p.used}/${p.limit} 次 · ${Math.round(p.windowMs / 60000)} 分钟窗口）：${p.outcome}，${verdict}${p.detail ? `；${p.detail}` : ''}`
      if (todoId) db.appendTodoTimeline(todoId, line)
      emit('core.failure.quota_probe', { todoId, topicId, agentId: p.agentId, outcome: p.outcome, originalCode: p.originalCode, code: res.failure.code, detail: p.detail })
    }
    return res
  }

  function resolveTodoLastErrorDiagnosis(todo) {
    const lastError = typeof todo?.lastError === 'string' ? todo.lastError : ''
    if (!lastError) return null

    const timeline = Array.isArray(todo.timeline) ? todo.timeline : []
    let lastRunFailed = null
    for (let i = timeline.length - 1; i >= 0; i -= 1) {
      const item = timeline[i]
      if (item && typeof item === 'object' && item.kind === 'run.failed') {
        lastRunFailed = item
        break
      }
    }

    if (lastRunFailed) {
      if (typeof lastRunFailed.error === 'string' && lastRunFailed.error === lastError) {
        return {
          code: String(lastRunFailed.errorCode || ''),
          remedy: String(lastRunFailed.remedy || ''),
          matchedRuleId: String(lastRunFailed.matchedRuleId || ''),
        }
      }
      return null
    }

    // Legacy compatibility fallback: only for cards with NO `run.failed` timeline entry.
    // Never classify non-engine failures (test gate, merge failure, stale worktree, etc.)
    // as harness/provider errors; require a matching legacy engine-failure timeline entry.
    if (todo.testGate?.executed && todo.testGate.exitCode !== 0 && todo.testGate.summary === lastError) {
      return null
    }
    const buildEventFull = `构建失败：${lastError}`
    const reviewEventFull = `独立审查失败：${lastError}`
    const buildEventClamped = clampText(buildEventFull, MAX_TIMELINE_EVENT_CHARS)
    const reviewEventClamped = clampText(reviewEventFull, MAX_TIMELINE_EVENT_CHARS)
    const hasLegacyEngineFailure = timeline.some(item => {
      const ev = typeof item === 'string' ? item : String(item?.event || '')
      return ev === buildEventFull
        || ev === reviewEventFull
        || ev === buildEventClamped
        || ev === reviewEventClamped
    })
    if (hasLegacyEngineFailure) {
      return classifyHarnessFailure(lastError)
    }
    return null
  }

  function documentBaseDir(todoId, artifactTopicId) {
    if (todoId) return deliverableBaseDir(db.getTodo(todoId))
    if (!artifactTopicId) return ''
    return topicWorkspace(workspaceDir, artifactTopicId)
  }

  function materializeMarkdown(text, projectId = '', scope = 'document', todoId = '', artifactTopicId = '') {
    return materializeLocalImagesInMarkdown(text, {
      db, dataDir, projectId, workspaceDir, scope, baseDir: documentBaseDir(todoId, artifactTopicId),
    })
  }

  function listArtifacts() {
    const groups = new Map()
    for (const topic of db.listTopics({ includeArchived: true })) {
      let baseDir
      try { baseDir = ensureTopicWorkspace(workspaceDir, topic.id, { create: false }) } catch { continue }
      const manifest = captureWorkspaceManifest(baseDir)
      const files = Object.entries(manifest.files)
        .filter(([path]) => !isSensitiveLocalPath(join(baseDir, path), { dataDir }))
        .map(([path, stat]) => ({ path, ...stat }))
      if (files.length) groups.set(topic.id, {
        topicId: topic.id, title: topic.title, baseDir, files, truncated: manifest.truncated, documents: [],
      })
    }
    for (const doc of db.listDocuments({ kind: 'artifact' })) {
      if (!groups.has(doc.topicId)) {
        groups.set(doc.topicId, {
          topicId: doc.topicId, title: db.getTopic(doc.topicId)?.title || doc.topicId,
          files: [], documents: [],
        })
      }
      groups.get(doc.topicId).documents.push(documentForPreview(doc))
    }
    return { groups: [...groups.values()] }
  }

  function materializeRunText(todo, text) {
    const baseDir = deliverableBaseDir(todo)
    if (!baseDir) return text
    return materializeLocalImagesInMarkdown(text, {
      db, dataDir, projectId: todo.projectId, workspaceDir, scope: 'todo', baseDir,
    })
  }

  // Resolve the linked card on read so moving the workspace never leaves a stale directory on a document.
  function documentForPreview(doc) {
    const baseDir = documentBaseDir(doc?.todoId, doc?.kind === 'artifact' && doc.topicId)
    return baseDir ? { ...doc, baseDir } : doc
  }

  async function getTodoDetail({ todoId }) {
    const todo = db.getTodo(todoId)
    if (!todo) throw new Error(`Todo not found: ${todoId}`)
    const project = db.getProject(todo.projectId)
    const diagnosis = resolveTodoLastErrorDiagnosis(todo)
    const warnPercent = db.getSettings().contextWarnPercent
    const modelWindows = collectKnownModelWindows()
    const baseDrift = await readTodoBaseDrift(todo, project)
    const enriched = {
      ...todo,
      modelState: enrichModelStateWithContext(todo.modelState, { warnPercent, modelWindows }),
      reviewModelState: enrichModelStateWithContext(todo.reviewModelState, { warnPercent, modelWindows }),
      lastErrorRemedy: diagnosis?.remedy || '',
      lastErrorCode: diagnosis?.code || '',
      lastErrorRuleId: diagnosis?.matchedRuleId || '',
      gateOwner: gateOwnerFor(todo, project),
      stall: stallView(todo.id),
      liveActivity: liveActivityView(todo.id),
      blockedBy: db.getUnmetDependencies(todo),
      reworkLimit: db.getSettings().maxAutoReworks ?? REWORK_STREAK_THRESHOLD,
      workJournal: db.listWorkJournal({ todoId: todo.id, limit: 8 }),
      journalPending: db.listPendingWorkJournal(todo.id).length > 0,
      projectMode: project?.mode || 'repo',
      stopUnconfirmed: unconfirmedStopView(todo),
      ...(baseDrift ? { baseDrift } : {}),
    }
    return { todoId: todo.id, todo: fitTodoDetail(enriched) }
  }

  async function getTodoConversation({ todoId, limit = 100 }) {
    const todo = db.getTodo(todoId)
    if (!todo) throw new Error(`Todo not found: ${todoId}`)
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100))
    const buildPage = (todo.sessionId && runtime) ? runtime.messages(todo.sessionId, { limit: safeLimit, tail: true }) : null
    const reviewPage = (todo.reviewSessionId && runtime) ? runtime.messages(todo.reviewSessionId, { limit: safeLimit, tail: true }) : null
    const buildLive = (todo.sessionId && runtime?.getSession) ? (runtime.getSession(todo.sessionId)?.live || null) : null
    const reviewLive = (todo.reviewSessionId && runtime?.getSession) ? (runtime.getSession(todo.reviewSessionId)?.live || null) : null
    return {
      todoId: todo.id,
      sessionId: todo.sessionId,
      reviewSessionId: todo.reviewSessionId,
      messages: buildPage?.messages || [],
      totalMessages: Number(buildPage?.total || 0),
      reviewMessages: reviewPage?.messages || [],
      totalReviewMessages: Number(reviewPage?.total || 0),
      ...(buildLive?.running ? { live: buildLive } : {}),
      ...(reviewLive?.running ? { reviewLive } : {}),
    }
  }

  // ---- Runtime event settlement (serial, idempotent, failover-aware) ----
  async function handleRuntimeEvent(event) {
    if (!event || disposed) return
    const type = String(event.type || event.event || '')
    // A shutdown cancellation belongs to startup reconciliation. Keep forwarding
    // final usage and message events while SQLite and the bridge are still open.
    if (shuttingDown && (type === 'chat.run.stopped' || type === 'abort.completed')) return
    const data = event.data && typeof event.data === 'object' ? event.data : event
    const sessionId = String(data.session_id || data.sessionId || '')
    const runId = String(data.run_id || data.runId || ''); runLogTap.observe(type, sessionId) // #55 run log tap

    // Track real activity for stall watchdog (heartbeat events do NOT refresh silence timer)
    if (sessionId && !isStallHeartbeat(type)) {
      for (const [watchTodoId, entry] of stallWatch.entries()) {
        if (entry.sessionId !== sessionId) continue
        const wasSuspicious = Boolean(entry.suspicious)
        entry.lastActivityAt = clock()
        entry.suspicious = false
        entry.unknownSince = 0
        if (type === 'chat.tool.started' || type === 'tool.started') {
          entry.openTools += 1
          const toolName = String(data.tool || data.name || data.toolName || '').trim()
          if (toolName) {
            if (!Array.isArray(entry.activeTools)) entry.activeTools = []
            entry.activeTools.push(toolName)
            if (entry.activeTools.length > 10) entry.activeTools.shift()
          }
        } else if (type === 'chat.tool.completed' || type === 'chat.tool.failed' || type === 'tool.completed' || type === 'tool.failed') {
          entry.openTools = Math.max(0, entry.openTools - 1)
          if (Array.isArray(entry.activeTools) && entry.activeTools.length) {
            const toolName = String(data.tool || data.name || data.toolName || '').trim()
            const idx = toolName ? entry.activeTools.lastIndexOf(toolName) : -1
            if (idx >= 0) entry.activeTools.splice(idx, 1)
            else entry.activeTools.shift()
          }
        }
        if (wasSuspicious) {
          emit('core.todo.stall.cleared', { todoId: watchTodoId, sessionId, phase: entry.phase })
        }
      }
      for (const tEntry of topicStallWatch.values()) {
        if (tEntry.sessionId !== sessionId) continue
        tEntry.lastActivityAt = clock()
        tEntry.suspicious = false
      }
    }

    // In-memory live execution telemetry for Kanban cards (zero SQLite writes; throttled SSE patch).
    if (sessionId) {
      for (const [actTodoId, act] of sessionActivity.entries()) {
        if (act.sessionId !== sessionId) continue
        const nowTs = clock()
        if (type === 'chat.tool.started' || type === 'tool.started') {
          act.toolCalls += 1
          const toolName = String(data.tool || data.name || data.toolName || '').trim() || 'tool'
          act.activeTool = toolName
          act.lastTool = toolName
          act.currentCommand = extractToolCommand(data)
          act.thinking = false
          act.updatedAt = nowTs
          emitLiveActivityThrottled(actTodoId, { force: true })
        } else if (type === 'chat.tool.completed' || type === 'chat.tool.failed' || type === 'tool.completed' || type === 'tool.failed') {
          const st = stallWatch.get(actTodoId)
          const finishedName = String(data.tool || data.name || data.toolName || act.activeTool || '').trim()
          if (finishedName) act.lastTool = finishedName
          act.activeTool = Array.isArray(st?.activeTools) && st.activeTools.length ? st.activeTools[st.activeTools.length - 1] : ''
          act.currentCommand = ''
          act.updatedAt = nowTs
          emitLiveActivityThrottled(actTodoId, { force: true })
        } else if (type === 'chat.thinking.delta' || type === 'thinking.delta' || type === 'reasoning.delta' || type === 'chat.reasoning.delta') {
          act.thinking = true
          act.updatedAt = nowTs
          emitLiveActivityThrottled(actTodoId)
        } else if (type === 'chat.message.delta' || type === 'message.delta' || type === 'text.delta') {
          if (act.thinking) {
            act.thinking = false
            act.updatedAt = nowTs
            emitLiveActivityThrottled(actTodoId)
          }
        }
      }
    }

    // Record applied model / effort state on active topic, build, or review
    if (type === 'chat.model.applied' || type === 'model.applied') {
      try {
        if (data.model_windows && typeof data.model_windows === 'object') {
          db.recordModelWindows(data.model_windows)
        }
        const ms = data.model_state && typeof data.model_state === 'object' ? data.model_state : null
        if (ms && sessionId) {
          const knownWindows = collectKnownModelWindows()
          const resolvedWindow = parseContextWindow(ms.contextWindow)
            ?? (ms.actualModelId ? resolveModelContextWindow(knownWindows, ms.actualModelId) : undefined)
            ?? null
          if (ms.actualModelId && resolvedWindow !== null) {
            db.recordModelWindows({ [ms.actualModelId]: resolvedWindow })
          }
          const normalizedMs = { ...ms, contextWindow: resolvedWindow }
          const line = formatModelStateTimeline(normalizedMs)
          const topic = db.getTopicBySessionId(sessionId)
          if (topic) {
            const merged = mergeAppliedModelState(topic.modelState, normalizedMs, sessionId)
            db.updateTopic(topic.id, { modelState: merged })
            emit('core.topic.model.applied', { topicId: topic.id, sessionId, modelState: merged })
          }
          const todo = db.getTodoBySessionId(sessionId)
          const isReviewSession = Boolean(todo && todo.reviewSessionId === sessionId && todo.sessionId !== sessionId)
          if (todo && !isReviewSession) {
            const merged = mergeAppliedModelState(todo.modelState, normalizedMs, sessionId)
            const nextTimeline = line ? [...(todo.timeline || []), { at: clock(), event: line }] : todo.timeline
            db.updateTodo(todo.id, { modelState: merged, timeline: nextTimeline })
            emit('core.todo.model.applied', { todoId: todo.id, sessionId, role: 'build', modelState: merged })
          } else if (todo && isReviewSession) {
            const mergedReview = mergeAppliedModelState(todo.reviewModelState, normalizedMs, sessionId)
            const nextTimeline = line ? [...(todo.timeline || []), { at: clock(), event: `审查会话 — ${line}` }] : todo.timeline
            db.updateTodo(todo.id, { reviewModelState: mergedReview, timeline: nextTimeline })
            emit('core.todo.model.applied', { todoId: todo.id, sessionId, role: 'review', reviewModelState: mergedReview })
          } else {
            for (const [revTodoId, rev] of activeReviews.entries()) {
              if (rev.sessionId === sessionId) {
                const revTodo = db.getTodo(revTodoId)
                if (revTodo) {
                  const mergedReview = mergeAppliedModelState(revTodo.reviewModelState, normalizedMs, sessionId)
                  const nextTimeline = line ? [...(revTodo.timeline || []), { at: clock(), event: `审查会话 — ${line}` }] : revTodo.timeline
                  db.updateTodo(revTodoId, { reviewModelState: mergedReview, timeline: nextTimeline })
                  emit('core.todo.model.applied', { todoId: revTodoId, sessionId, role: 'review', reviewModelState: mergedReview })
                }
              }
            }
          }
        }
      } catch (err) {
        if (disposed) return
        if (isSqliteLockError(err)) {
          log?.warn?.('[core] model.applied metadata skipped (database locked)', { sessionId, error: String(err?.message || err) })
          return
        }
        throw err
      }
      return
    }

    // Record usage events immediately
    if (type === 'chat.usage.updated' || type === 'usage.updated') {
      try {
        const u = data.usage
        if (u && typeof u === 'object') {
          const topic = db.getTopicBySessionId(sessionId)
          const todo = topic ? null : db.getTodoBySessionId(sessionId)
          const executor = !topic && !todo && db.getExecutorTopic(sessionId)
          const executorId = executor && Object.keys(executor.executorSessions).find(id => executor.executorSessions[id] === sessionId)
          const isReviewSession = Boolean(todo && todo.reviewSessionId === sessionId && todo.sessionId !== sessionId)
          const revAgentId = isReviewSession
            ? (activeReviews.get(todo.id)?.agentId || todo.reviewerAgentId || db.getProject(todo.projectId)?.reviewerAgentId || '')
            : ''
          const agent = executorId ? db.getAgent(executorId) : topic
            ? db.getAgent(topic.chiefAgentId)
            : (isReviewSession ? (revAgentId ? db.getAgent(revAgentId) : null) : (todo ? db.getAgent(todo.agentId) : null))
          const actualModel = String(
            data.model
            || topic?.modelState?.actualModelId
            || (isReviewSession ? todo?.reviewModelState?.actualModelId : todo?.modelState?.actualModelId)
            || agent?.model
            || '',
          )
          let accountedUsage = u
          const alreadyRecordedRun = Boolean(sessionId && runId && db.hasUsageForRun?.(sessionId, runId))
          if (!alreadyRecordedRun && !u.usageAccounting && resolveUsageScope(u) === USAGE_SCOPES.sessionCumulative) {
            const cid = String(u.usageCycleId || u.cycleId || '').trim()
            const stateKey = sessionId || cid || '__default__'
            const prepared = prepareUsageCycleState(rawCumulativeUsageStates.get(stateKey) || null, {
              scope: USAGE_SCOPES.sessionCumulative,
              cycleId: cid,
              sessionOpened: u.sessionOpened || '',
              baselineKnown: u.usageBaselineKnown,
              now: clock(),
            })
            const reconciled = reconcileRunUsage({
              rawUsage: u,
              scope: USAGE_SCOPES.sessionCumulative,
              cycleState: prepared,
              cycleId: cid,
              now: clock(),
            })
            if (reconciled.nextState) rawCumulativeUsageStates.set(stateKey, reconciled.nextState)
            accountedUsage = reconciled.usage || u
          }
          const billable = alreadyRecordedRun ? null : extractBillableUsage(accountedUsage)
          if (billable) {
            db.recordUsage({
              sessionId,
              runId,
              topicId: topic?.id || executor?.id || '',
              todoId: todo?.id || '',
              projectId: topic?.projectId || todo?.projectId || '',
              agentId: agent?.id || '',
              harness: agent?.harness || '',
              provider: agent?.provider || '',
              model: actualModel,
              inputTokens: billable.inputTokens,
              outputTokens: billable.outputTokens,
              cacheReadTokens: billable.cacheReadTokens,
              cacheWriteTokens: billable.cacheWriteTokens,
              totalTokens: billable.totalTokens,
              isEstimated: billable.isEstimated,
            })
          }
          const ctxEvent = data.context_usage && typeof data.context_usage === 'object' ? data.context_usage : null
          const used = parseContextUsed(ctxEvent?.contextUsed) ?? parseContextUsed(u.contextUsed)
          const reportedWindow = parseContextWindow(ctxEvent?.contextSize) ?? parseContextWindow(u.contextSize) ?? null
          const reportedModel = String(data.model || '')
          if (reportedWindow !== null && actualModel) {
            db.recordModelWindows({ [actualModel]: reportedWindow })
          }
          const target = topic || todo
          if (target && (used !== null || reportedWindow !== null)) {
            const prevMs = topic
              ? (topic.modelState && typeof topic.modelState === 'object' ? topic.modelState : {})
              : (isReviewSession
                  ? (todo.reviewModelState && typeof todo.reviewModelState === 'object' ? todo.reviewModelState : {})
                  : (todo.modelState && typeof todo.modelState === 'object' ? todo.modelState : {}))
            const knownWindows = collectKnownModelWindows()
            const lookupModel = prevMs.unsupported ? reportedModel : actualModel
            const resolvedWindow = parseContextWindow(prevMs.contextWindow)
              ?? (lookupModel ? resolveModelContextWindow(knownWindows, lookupModel) : undefined)
              ?? reportedWindow
              ?? null
            const nextMs = {
              ...prevMs,
              ...(reportedModel && !prevMs.actualModelId && !prevMs.unsupported ? { actualModelId: reportedModel } : {}),
              contextWindow: resolvedWindow,
              ...(used !== null
                ? {
                    contextUsed: used,
                    contextUsedSource: 'usage_update',
                    contextUpdatedAt: clock(),
                  }
                : {}),
            }
            if (topic) db.updateTopic(topic.id, { modelState: nextMs })
            else if (todo && isReviewSession) db.updateTodo(todo.id, { reviewModelState: nextMs })
            else if (todo) db.updateTodo(todo.id, { modelState: nextMs })
            const threshold = evaluateContextThreshold({
              contextUsed: used,
              contextWindow: resolvedWindow,
              warnPercent: db.getSettings().contextWarnPercent,
            })
            if (threshold.shouldWarn) {
              emit('core.context.threshold.warn', {
                sessionId,
                topicId: topic?.id || '',
                todoId: todo?.id || '',
                model: actualModel,
                ...threshold,
              })
            }
          }
        }
      } catch (err) {
        if (disposed) return
        if (isSqliteLockError(err)) {
          log?.warn?.('[core] usage.updated metadata skipped (database locked)', { sessionId, error: String(err?.message || err) })
          return
        }
        throw err
      }
      return
    }

    const isCompleted = type === 'chat.run.completed' || type === 'run.completed'
    const isFailed = type === 'chat.run.failed' || type === 'run.failed'
    const isStopped = type === 'chat.run.stopped' || type === 'abort.completed'
    if (!isCompleted && !isFailed && !isStopped) return
    // A local stop completes the caller, not necessarily the engine. Retain the same owner,
    // slot and run id until the adapter confirms the stop, even after a bounded wait fails.
    // #130: the same holds for a local failure that left an unconfirmed stop behind (the viewing process died under a
    // running gateway turn, a turn given up locally): the owner of a card's build/review run or of a topic's chief or
    // executor turn, its worktree, slot and queue stay until the original turn's reply or the user's acknowledgement,
    // then this very event settles once. Until then nothing fails over, wakes, drains a queue or opens a fresh session.
    // A failure the original turn answered itself (max_tokens, refusal, a JSON-RPC error; for Hermes only its terminal
    // admitted_turn_failed) has no held stop and settles as before. A Hermes answer that does not prove the turn ended
    // (no valid stopReason, a lost link, an unknown outcome) leaves a held stop (reply-unverified) and is held here.
    const heldFailure = isFailed && sessionId && Boolean(runtime?.stopStatus?.(sessionId)?.held?.length)
    const pending = (isStopped || heldFailure) && sessionId && runtime?.pendingCancellation?.(sessionId)
    if (pending) {
      for (const owners of [activeTopicRuns, activeBuilds, activeReviews]) {
        for (const [id, active] of owners) {
          if (active.sessionId !== sessionId || (active.runId && runId && active.runId !== runId)) continue
          const { dispatchId } = active
          if (heldFailure && !active.heldFailureNoted) {
            active.heldFailureNoted = true
            const status = runtime.stopStatus(sessionId)
            if (owners === activeTopicRuns) {
              const message = db.appendTopicMessage(id, {
                role: 'system',
                content: `会话异常结束，但原回合未确认结束，保留本轮与待发消息，暂停切换备用模型、自动唤醒和队列发送：${unconfirmedStopText(status)}。${UNCONFIRMED_TOPIC_STOP_HINT}`,
                meta: { ...active.executor, kind: 'stop_unconfirmed' },
              })
              emit('core.topic.message', { topicId: id, message })
            } else {
              db.appendTodoTimeline(id, `${owners === activeReviews ? '独立审查' : '构建'}会话异常结束，但原回合未确认结束，保留任务、工作树与并发名额，暂停结算、续跑与重派：${unconfirmedStopText(status)}。${UNCONFIRMED_STOP_HINT}`)
            }
          }
          pending.then(() => {
            if (owners.get(id)?.dispatchId === dispatchId) return handleRuntimeEvent(event)
          }).catch(err => log?.warn?.('[core] deferred stop failed', err))
          return
        }
      }
      if (isStopped) return
    }
    if (sessionId) unsettledSessions.delete(sessionId)

    // Watchdog-initiated stops own cooldown/failover/transition directly; suppress synthetic chat.run.stopped
    // while still allowing genuine chat.run.completed / chat.run.failed races to settle normally.
    if (isStopped && sessionId) {
      const wd = watchdogStoppingRuns.get(sessionId)
      if (wd) {
        const stillOwned = (wd.kind === 'topic' && activeTopicRuns.get(wd.entityId)?.dispatchId === wd.dispatchId)
          || (wd.kind === 'build' && activeBuilds.get(wd.entityId)?.dispatchId === wd.dispatchId)
          || (wd.kind === 'review' && activeReviews.get(wd.entityId)?.dispatchId === wd.dispatchId)
        if (stillOwned) return
      }
    }

    // 0. Check independent read-only Plan Critique runs (#255 OPT-1 Slice 3)
    if (sessionId && activePlanCritiques.has(sessionId)) {
      const critique = activePlanCritiques.get(sessionId)
      if (!critique.runId || !runId || critique.runId === runId) {
        activePlanCritiques.delete(sessionId)
        try {
          if (isCompleted) {
            const rawReply = readLastAssistantReply(sessionId)
            const critiqueText = String(rawReply || '').trim() || '独立方案批判已完成（未输出正文）。'
            const now = clock()
            const card = db.getCard(critique.cardId)
            const todo = db.getTodo(critique.todoId)
            const header = `【独立方案批判 · ${critique.reviewerName}】\n${critiqueText}`
            if (todo) {
              db.appendTodoChat(todo.id, { role: 'assistant', text: header, src: 'critique', runId })
              db.appendTodoTimeline(todo.id, `独立方案批判（Critique · ${critique.reviewerName}）已完成`)
            }
            if (critique.topicId && card) {
              const msg = db.appendTopicMessage(critique.topicId, {
                role: 'assistant',
                content: `[card:${card.id} r${Number(card.revision || 1)} · ${card.title}]\n${header}`,
                meta: {
                  cardId: card.id,
                  cardKind: 'plan',
                  cardThread: true,
                  cardCritique: true,
                  critiqueReviewer: critique.reviewerName,
                },
              })
              emit('core.topic.message', { topicId: critique.topicId, message: msg })
            }
            if (card && (card.status === 'open' || card.status === 'put_aside')) {
              const nextBody = appendPlanCritiqueSection(card.body, critiqueText, critique.reviewerName)
              const liveFacts = todo ? await buildHostDeliverySnapshotForTodo(todo) : card.facts
              const revised = db.reviseCard(
                card.id,
                { body: nextBody, facts: liveFacts },
                { actor: 'reviewer', reason: 'plan_critique', reopenIfPutAside: false, now },
              )
              db.recordCardObservation({
                cardId: revised.id,
                eventKind: 'critique_completed',
                actor: 'reviewer',
                payload: { reviewerAgentId: critique.reviewerAgentId, reviewerName: critique.reviewerName, chars: critiqueText.length },
                at: now,
              })
              emit('core.card.revised', { card: enrichCardForRead(revised), trigger: 'plan_critique' })
            }
          } else {
            const errNote = isStopped ? '独立方案批判已中止' : `独立方案批判失败：${String(data.error || '审查会话异常结束')}`
            if (critique.todoId && db.getTodo(critique.todoId)) {
              db.appendTodoTimeline(critique.todoId, errNote)
            }
            const card = db.getCard(critique.cardId)
            if (critique.topicId && card) {
              const msg = db.appendTopicMessage(critique.topicId, {
                role: 'system',
                content: `[card:${card.id} r${Number(card.revision || 1)} · ${card.title}]\n${errNote}`,
                meta: { cardId: card.id, cardKind: 'plan', cardThread: true, cardCritique: true },
              })
              emit('core.topic.message', { topicId: critique.topicId, message: msg })
            }
          }
        } catch (err) {
          log?.warn?.('[core] plan critique settlement failed', { cardId: critique.cardId, error: String(err?.message || err) })
        } finally {
          try { runtime?.remove?.(sessionId) } catch {}
        }
        return
      }
    }

    // 1. Check active topic runs FIRST (outbox-backed atomic settlement; diagnosis runs outside session lock
    // so stopTopicRun never deadlocks against a slow failure probe, and transient DB locks retry via outbox).
    let matchedTopic = null
    for (const [topicId, active] of activeTopicRuns.entries()) {
      if (active.sessionId !== sessionId) continue
      if (active.runId && runId && active.runId !== runId) continue
      matchedTopic = { topicId, active }
      break
    }
    if (matchedTopic) {
      const { topicId, active } = matchedTopic
      const effectiveRunId = runId || active.runId || ''
      const userAborted = isStopped || (isFailed && isUserAbortedFailure(data, data.error))
      const liveEvent = { ...data, __terminalKind: isCompleted ? 'completed' : (userAborted ? 'stopped' : 'failed') }

      if (isFailed && !userAborted) {
        if (effectiveRunId && (settledRuns.has(effectiveRunId) || db.hasAppliedSettlement(effectiveRunId))) return
        if (diagnosingTopicRuns.get(topicId)?.dispatchId === active.dispatchId) return
        const refused = data.stop_reason === 'refusal' || data.error_code === 'acp_refusal'
        const rawErrText = String(data.error || '会话执行失败')
        const tailExcerpt = extractProviderErrorExcerpt(data.turn_tail)
        let errText = (tailExcerpt && !rawErrText.includes(tailExcerpt.slice(0, 40)) && /^(?:Internal error|ACP process exited|HARNESS_STREAM_ERROR)/i.test(rawErrText.trim()))
          ? clampText(`${rawErrText} — ${tailExcerpt}`, 2000)
          : rawErrText
        const chief = active.agentId ? db.getAgent(active.agentId) : null
        diagnosingTopicRuns.set(topicId, { runId: effectiveRunId, dispatchId: active.dispatchId })
        if (effectiveRunId) runtime?.updateRunSettlementMeta?.(effectiveRunId, { diagnosing: true })
        let failure
        try {
          ({ failure } = await diagnoseRunFailure(data, errText, chief, { topicId })) // #91
        } finally {
          if (diagnosingTopicRuns.get(topicId)?.dispatchId === active.dispatchId) diagnosingTopicRuns.delete(topicId)
        }
        if (disposed || shuttingDown) return
        if (effectiveRunId) runtime?.updateRunSettlementMeta?.(effectiveRunId, { diagnosing: false, diagnosedFailure: failure })

        const postFail = await serializeSessionEvent(sessionId || effectiveRunId || '__terminal__', async () => {
          if (disposed || shuttingDown) return { skipDrain: true }
          // A manual stop during diagnosis owns this turn. Never relaunch it or settle its successor.
          if (activeTopicRuns.get(topicId) !== active || stoppingTopics.has(topicId)) return { skipDrain: true }
          if (effectiveRunId && (settledRuns.has(effectiveRunId) || db.hasAppliedSettlement(effectiveRunId))) return { skipDrain: true }
          const topic = db.getTopic(topicId)
          if (!topic) return { skipDrain: true }
          const cls = resolveEffectiveModelFailure(errText, failure)
          const chiefQuotaKind = quotaFailureKind(failure, cls)
          if (cls.switchable && chief?.autoFallback) {
            let fallback = null
            try {
              db.withTransaction('topic_failover_prep', () => {
                db.recordConfigCooldown({ agentId: chief.id, configId: active.configId, category: chiefQuotaKind === 'quota' ? QUOTA_COOLDOWN_CATEGORY : cls.category, reason: errText })
                if (chiefQuotaKind === 'quota') syncQuotaPause(chief)
                const tried = mergeTriedConfigIds(active.triedConfigIds, active.configId)
                fallback = selectNextFallbackConfig({
                  agent: chief,
                  failedConfigId: active.configId,
                  cooldowns: db.listCooldownsForAgent(chief.id),
                  excludeConfigIds: tried,
                })
                if (fallback) {
                  db.appendTopicMessage(topicId, {
                    role: 'system',
                    meta: active.executor,
                    content: `模型故障（${cls.label}），自动切换至 ${formatConfigLabel(fallback.config, fallback.index)} 重试。`,
                  })
                }
              })
            } catch (err) {
              if (isSqliteLockError(err)) {
                log?.warn?.('[core] topic failover deferred (database locked)', { topicId, runId: effectiveRunId, error: String(err?.message || err) })
                // Release live runner ownership so flushPendingTopicOutbox / tickWatchdog / retry timer can replay
                // the failed outbox once the write lock clears; topics.running=1 + hasPendingTopicOutbox() keep the topic gated.
                if (activeTopicRuns.get(topicId) === active) activeTopicRuns.delete(topicId)
                topicStallWatch.delete(topicId)
                scheduleOutboxRetry()
                return { skipDrain: true }
              }
              throw err
            }
            if (fallback) {
              const tried = mergeTriedConfigIds(active.triedConfigIds, active.configId)
              const retryWakeIds = collectMetaWakeIds(active)
              releaseTopicRun(topicId, 'pending')
              topicStallWatch.delete(topicId)
              try {
                const launched = launchTopicTurn(topic, active.text, {
                  messageId: active.messageId,
                  overrideConfigId: fallback.config.id,
                  triedConfigIds: tried,
                  freshSession: true,
                  meta: active.executor || (retryWakeIds.length ? { wakeId: retryWakeIds[0], wakeIds: retryWakeIds } : {}),
                })
                if (effectiveRunId) {
                  db.recordAppliedSettlement({
                    runId: effectiveRunId, sessionId, topicId, todoId: '', terminalKind: 'failed',
                    result: { failover: true, nextRunId: launched?.runId || '' }, appliedAt: clock(),
                  })
                  settledRuns.add(effectiveRunId)
                  try { runtime?.markOutboxApplied?.(effectiveRunId, clock()) } catch {}
                }
                return { skipDrain: true }
              } catch (err) {
                errText += `。备用模型启动失败：${clampText(String(err?.message || err), 300)}`
              }
            }
          }
          const res = consumeTopicSettlementSync({
            topicId,
            runId: effectiveRunId,
            sessionId,
            active,
            liveEvent,
            diagnosed: { errText, failure, refused, chief, chiefQuotaKind },
          })
          if (res?.deferred) {
            // Release live runner ownership so flushPendingTopicOutbox / tickWatchdog / retry timer can replay
            // the failed outbox once the write lock clears; topics.running=1 + hasPendingTopicOutbox() keep the topic gated.
            if (activeTopicRuns.get(topicId) === active) activeTopicRuns.delete(topicId)
            topicStallWatch.delete(topicId)
            return { skipDrain: true }
          }
          return { skipDrain: Boolean(res?.stopIntent || res?.alreadyApplied) }
        })
        if (!postFail?.skipDrain && !shuttingDown) {
          await drainTopicQueue(topicId)
        }
        return
      }

      const postTurn = await serializeSessionEvent(sessionId || effectiveRunId || '__terminal__', async () => {
        if (activeTopicRuns.get(topicId) !== active) return { skipDrain: true }
        const intent = stoppingTopics.get(topicId)
        if (userAborted && intent && intent.dispatchId === active.dispatchId) {
          // If stopTopicRun is still waiting for the engine's cancel ack, keep stoppingTopics intact and let
          // stopTopicRun's finalizeTopicStopLocked re-read the queue and build the receipt after cancel ack returns.
          if (intent.waiting) {
            intent.terminalObserved = true
            return { skipDrain: true }
          }
          finalizeTopicStopInLock(topicId, intent)
          return { skipDrain: true }
        }
        if (effectiveRunId && (settledRuns.has(effectiveRunId) || db.hasAppliedSettlement(effectiveRunId))) {
          return { skipDrain: true }
        }
        const deferClearStopping = Boolean(intent?.waiting)
        const res = consumeTopicSettlementSync({
          topicId,
          runId: effectiveRunId,
          sessionId,
          active,
          liveEvent,
          stopIntentOverride: Boolean(intent && intent.dispatchId === active.dispatchId),
          deferClearStopping,
        })
        if (res?.deferred) {
          // Release live runner ownership so watchdog does not stall-heal an already-completed run;
          // hasPendingTopicOutbox() + topics.running=1 keep the topic gated until outbox retry commits.
          if (activeTopicRuns.get(topicId) === active) activeTopicRuns.delete(topicId)
          topicStallWatch.delete(topicId)
          return { skipDrain: true }
        }
        return {
          skipDrain: Boolean(res?.stopIntent || res?.alreadyApplied || !isCompleted),
          shouldAutoCompact: Boolean(isCompleted && !active.executor && !res?.stopIntent && !res?.alreadyApplied),
        }
      })
      if (!postTurn?.skipDrain && !shuttingDown) {
        const next = await drainTopicQueue(topicId)
        // Not awaited: the compaction runs in the background; messages arriving meanwhile queue (topicCompacting).
        if (!next && postTurn?.shouldAutoCompact) autoCompactTopic(topicId, effectiveRunId)
      }
      return
    }

    // 2. Check active todo builds (outbox-backed atomic settlement; serialized per todo)
    let matchedBuild = null
    for (const [todoId, active] of activeBuilds.entries()) {
      if (active.sessionId !== sessionId) continue
      if (active.runId && runId && active.runId !== runId) continue
      matchedBuild = { todoId, active }
      break
    }
    if (matchedBuild) {
      const { todoId, active } = matchedBuild
      const effectiveRunId = runId || active.runId || ''
      const userAborted = isStopped || (isFailed && isUserAbortedFailure(data, data.error))
      const liveEvent = { ...data, __terminalKind: isCompleted ? 'completed' : (userAborted ? 'stopped' : 'failed') }
      let buildDeferred = false
      await serializeTodoSettlement(todoId, async () => {
        if (activeBuilds.get(todoId) !== active) return
        if (effectiveRunId && (settledRuns.has(effectiveRunId) || db.hasAppliedSettlement(effectiveRunId))) return
        settlingRuns.add(todoId)
        settlingBuildMeta.set(todoId, { runId: effectiveRunId, dispatchId: active.dispatchId || '', sessionId: active.sessionId || sessionId || '' })
        activeBuilds.delete(todoId)
        forgetStall(todoId)
        try {
          const res = await consumeBuildSettlement({
            todoId,
            runId: effectiveRunId,
            sessionId,
            active,
            liveEvent,
            fromBoot: false,
          })
          buildDeferred = Boolean(res?.deferred)
        } catch (err) {
          if (disposed) return
          const msg = clampText(String(err?.message || err || '构建收尾异常'), MAX_LAST_ERROR_CHARS)
          log?.warn?.('[core] settleBuildRun threw unexpectedly', { todoId, error: msg })
          const cur = db.getTodo(todoId)
          if (cur && cur.phase === 'building' && !activeBuilds.has(todoId)) {
            const failedPhase = canTransition(cur.phase, 'BUILD_FAILED') ? transitionPhase(cur.phase, 'BUILD_FAILED') : 'failed'
            const failed = db.updateTodo(todoId, {
              phase: failedPhase,
              lastError: msg,
              failedCount: Number(cur.failedCount || 0) + 1,
              timeline: [...(cur.timeline || []), { at: clock(), event: `构建收尾异常，已自动退回失败（工作树已保留）：${msg}` }],
            })
            emit('core.todo.build.failed', { todo: failed, error: msg, errorCode: err?.code })
            await wakeManagingTopic(failed, 'build_failed', `构建收尾异常：${msg}`).catch(() => {})
          }
        } finally {
          if (!activeBuilds.has(todoId) && !activeReviews.has(todoId)) clearLiveActivity(todoId)
          settlingBuildMeta.delete(todoId)
          settlingRuns.delete(todoId)
        }
      })
      if (!buildDeferred && !shuttingDown && db.listTodoQueue().length > 0) await drainTodoQueue().catch(() => {})
      return
    }

    // 3. Check active independent reviews (outbox-backed atomic settlement; serialized per todo)
    let matchedReview = null
    for (const [todoId, active] of activeReviews.entries()) {
      if (active.sessionId !== sessionId) continue
      if (active.runId && runId && active.runId !== runId) continue
      matchedReview = { todoId, active }
      break
    }
    if (matchedReview) {
      const { todoId, active } = matchedReview
      const effectiveRunId = runId || active.runId || ''
      const userAborted = isStopped || (isFailed && isUserAbortedFailure(data, data.error))
      const liveEvent = { ...data, __terminalKind: isCompleted ? 'completed' : (userAborted ? 'stopped' : 'failed') }
      let reviewDeferred = false
      let reviewSkipDrain = false
      let autoMergePlan = null
      await serializeTodoSettlement(todoId, async () => {
        if (activeReviews.get(todoId) !== active) return
        // A real completion/failure may already be queued when rework starts.
        // Settle it only if the replacement failed to take ownership.
        if (active.replacing) {
          await active.replacing
          if (shuttingDown || activeReviews.get(todoId) !== active) return
        }
        if (effectiveRunId && (settledRuns.has(effectiveRunId) || db.hasAppliedSettlement(effectiveRunId))) return
        settlingRuns.add(todoId)
        activeReviews.delete(todoId)
        forgetStall(todoId)
        try {
          const res = await consumeReviewSettlement({
            todoId,
            runId: effectiveRunId,
            sessionId,
            active,
            liveEvent,
            fromBoot: false,
          })
          reviewDeferred = Boolean(res?.deferred)
          reviewSkipDrain = Boolean(res?.skipDrain)
          if (res?.autoMergePlan) autoMergePlan = res.autoMergePlan
        } catch (err) {
          if (disposed) return
          const msg = clampText(String(err?.message || err || '审查收尾异常'), MAX_LAST_ERROR_CHARS)
          log?.warn?.('[core] settleReviewRun threw unexpectedly', { todoId, error: msg })
          const cur = db.getTodo(todoId)
          if (cur && cur.phase === 'reviewing' && !activeReviews.has(todoId)) {
            const failedPhase = canTransition(cur.phase, 'BUILD_FAILED') ? transitionPhase(cur.phase, 'BUILD_FAILED') : 'failed'
            const failed = db.updateTodo(todoId, {
              phase: failedPhase,
              lastError: msg,
              timeline: [...(cur.timeline || []), { at: clock(), event: `独立审查收尾异常，已自动退回失败：${msg}` }],
            })
            emit('core.todo.review.failed', { todo: failed, error: msg })
            await wakeManagingTopic(failed, 'review_failed', `独立审查收尾异常：${msg}`).catch(() => {})
          }
        } finally {
          if (!activeBuilds.has(todoId) && !activeReviews.has(todoId)) clearLiveActivity(todoId)
          settlingRuns.delete(todoId)
        }
      })
      if (autoMergePlan && !shuttingDown) {
        await executeApprovedAutoMerge(autoMergePlan)
      }
      if (!reviewDeferred && !reviewSkipDrain && !shuttingDown && db.listTodoQueue().length > 0) await drainTodoQueue().catch(() => {})
      return
    }
  }

  // ---- Schedules ----
  function saveSchedule(input = {}, { caller = 'user' } = {}) {
    const existing = input.id ? db.getSchedule(input.id) : null
    if (!existing && db.listSchedules({ withRuns: false }).length >= MAX_SCHEDULES) {
      throw new Error(`定时规则数量已达上限（${MAX_SCHEDULES}）`)
    }
    const normalized = normalizeScheduleInput(input, existing)
    // #61: card target → the card must exist; topic target → the topic must exist and not be archived. An archived topic
    // is never (re)saved as the target, projectId follows a retarget, and a stale "target gone" auto-disable reason is cleared.
    const { projectId, todo, targetFix } = assertScheduleTarget(normalized, { getTodo: db.getTodo, getTopic: db.getTopic }, { existing, input })
    let scheduleOverrideNote = ''
    const cardProject = todo && normalized.agentId ? db.getProject(todo.projectId) : null
    if (cardProject?.systemKey === 'adhoc') {
      assertAdhocAgentUnchanged(todo, normalized.agentId)
      validateChiefAgentDispatch({ project: cardProject, requestedAgentId: todo.agentId, caller })
    } else if (caller === 'chief' && normalized.target === 'card' && normalized.agentId) {
      const schProj = projectId ? db.getProject(projectId) : null
      const explicitAgentInput = input.agentId !== undefined && String(input.agentId).trim() !== ''
      const resolvedInput = explicitAgentInput ? db.findAgentByRef(String(input.agentId).trim()) : null
      const resolvedInputId = resolvedInput ? resolvedInput.id : String(input.agentId || '').trim()
      const agentChanged = !existing || (explicitAgentInput && resolvedInputId !== existing.agentId)
      const check = validateChiefAgentDispatch({
        project: schProj,
        requestedAgentId: normalized.agentId,
        caller: 'chief',
        allowAgentOverride: Boolean(input.allowAgentOverride),
        overrideReason: String(input.overrideReason || ''),
        enforceOwnership: agentChanged,
      })
      normalized.agentId = check.agentId
      if (agentChanged && check.overrideNote) scheduleOverrideNote = check.overrideNote
    }
    const isReenabling = Boolean(existing && !existing.enabled && normalized.enabled)
    const keepCompletedOnce = Boolean(
      existing
      && existing.frequency === 'once'
      && normalized.frequency === 'once'
      && Number(existing.nextRunAt || 0) === 0
      && normalized.runAtIso === existing.runAtIso
      && normalized.timezone === existing.timezone
      && !isReenabling,
    )
    const nextRunAt = keepCompletedOnce ? 0 : computeNextRunAt(normalized, Date.now())
    // A user (re-)enable clears the auto-disable reason and the failure counters; a disable stops pending retries.
    const lifecycle = normalized.enabled
      ? (existing && !existing.enabled ? { disabledReason: '', failCount: 0, probeChecks: 0, retryAt: 0 } : {})
      : { retryAt: 0, checkAt: 0 }
    const savedSchedule = db.saveSchedule({
      ...(existing ? { id: existing.id } : {}),
      ...normalized,
      projectId,
      nextRunAt,
      ...lifecycle,
      ...targetFix,
    })
    if (scheduleOverrideNote && normalized.todoId) {
      db.appendTodoTimeline(normalized.todoId, `定时调度${scheduleOverrideNote}`)
    }
    return savedSchedule
  }

  // #61: trigger / tick policy lives in schedule-engine.createScheduleRunner (card → startBuild exactly as before,
  // topic → ledgered wake message, quota retry with probe + backoff + limits). Built on first use.
  let scheduleRunner = null
  function getScheduleRunner() {
    if (scheduleRunner) return scheduleRunner
    scheduleRunner = createScheduleRunner({
      db,
      startBuild,
      sendTopicMessage,
      emit,
      chiefAgentFor: topic => pickAgentByRole(topic.chiefAgentId || db.getSettings().chiefAgentId, 'chief'),
      builderAgentFor: (todo, agentId) => builderAgentForTodo(todo, agentId),
      quotaPaused: (agent, now) => quotaGateStatus({ agent, cooldowns: db.listCooldownsForAgent(agent.id), nowMs: now }).paused,
      probeQuota: agent => (typeof quotaProbe === 'function' ? quotaProbe : defaultQuotaProbe)({ agent }),
      canAutoRun: () => Boolean(runtime),
      isStopping: () => shuttingDown,
    })
    return scheduleRunner
  }

  async function triggerSchedule(scheduleId, now = Date.now()) {
    return getScheduleRunner().trigger(scheduleId, now, { mode: 'manual' })
  }

  let scheduleTickInFlight = false
  async function tickSchedules(now = Date.now()) {
    if (shuttingDown || scheduleTickInFlight) return []
    scheduleTickInFlight = true
    try {
      return await getScheduleRunner().tick(now)
    } finally {
      scheduleTickInFlight = false
    }
  }

  async function stopStalledSession(sessionId, options = undefined) {
    if (!runtime || typeof runtime.stop !== 'function') {
      return { ok: false, error: '当前运行时不提供 stop 接口' }
    }
    let timer = null
    try {
      const res = await Promise.race([
        Promise.resolve().then(() => (options ? runtime.stop(sessionId, options) : runtime.stop(sessionId))),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`${Math.max(1, Math.round(stallStopTimeoutMs / 1000))} 秒内未收到宿主停止确认`)),
            Math.max(50, Number(stallStopTimeoutMs) || 5000),
          )
        }),
      ])
      if (res && typeof res === 'object' && res.ok === false) {
        return {
          ok: false,
          error: String(res.error || res.message || '宿主返回 ok:false').slice(0, 160),
          stopped: Boolean(res.stopped),
          cancelEffective: Boolean(res.cancelEffective),
          rejected: Boolean(res.rejected),
        }
      }
      const settled = await runtime.waitForStop?.(sessionId)
      if (settled === false) return { ok: false, pending: true, error: unconfirmedStopError(sessionId) }
      if (settled == null && runtime.isRunning?.(sessionId)) {
        const ended = await waitSessionsEnded([sessionId], 400)
        if (!ended) unsettledSessions.add(sessionId)
      }
      return { ok: true, error: '' }
    } catch (err) {
      return { ok: false, error: String(err?.message || err || '停止失败').slice(0, 160) }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  // A stop waiting can no longer confirm (process exited, previous kernel, both graces passed) says why and what the
  // user can do; one still inside its grace keeps the plain timeout text.
  function unconfirmedStopError(sessionId) {
    const status = runtime?.stopStatus?.(sessionId)
    if (!status?.held?.length) return '引擎停止超时，仍保留当前运行，请稍后再试'
    const timedOut = status.held.every(h => h.reason === 'cancel-unanswered')
    return `${timedOut ? '引擎停止超时，仍保留当前运行' : '引擎未确认停止，已保留任务和工作树'}：${unconfirmedStopText(status)}。${UNCONFIRMED_STOP_HINT}`
  }

  function currentWatchdogConfig() {
    const s = db.getSettings()
    const warnMs = Math.max(1000, Number(s.buildStallWarnMs || 10 * 60 * 1000))
    const healMs = Math.max(warnMs + 1000, Number(s.buildStallHealMs || 30 * 60 * 1000))
    const cooldownMs = Math.max(1000, Number(s.buildStallCooldownMs || 5 * 60 * 1000))
    const rawFirst = firstResponseTimeoutMs !== undefined && firstResponseTimeoutMs !== null
      ? Number(firstResponseTimeoutMs)
      : Number(s.firstResponseTimeoutMs || DEFAULT_FIRST_RESPONSE_TIMEOUT_MS)
    const firstResponseMs = Number.isFinite(rawFirst) && rawFirst > 0 ? Math.max(200, Math.floor(rawFirst)) : DEFAULT_FIRST_RESPONSE_TIMEOUT_MS
    return {
      enabled: s.buildStallWatchdog !== false,
      warnMs,
      healMs,
      cooldownMs,
      firstResponseMs,
    }
  }

  async function tickWatchdog(now = clock()) {
    const cfg = shuttingDown ? null : currentWatchdogConfig()
    if (!cfg?.enabled) {
      return { checked: 0, warned: [], healed: [], skipped: [], orphaned: [], topicsHealed: [] }
    }
    if (watchdogTickInFlight) {
      watchdogTickAgain = true
      return { checked: 0, warned: [], healed: [], skipped: [], orphaned: [], topicsHealed: [], coalesced: true }
    }
    watchdogTickInFlight = true
    try {
      return await runWatchdogTick(now, cfg)
    } finally {
      watchdogTickInFlight = false
      if (watchdogTickAgain && !shuttingDown) {
        watchdogTickAgain = false
        void tickWatchdog(clock()).catch(() => {})
      }
    }
  }

  async function runWatchdogTick(now, cfg) {
    const warned = []
    const healed = []
    const skipped = []
    const orphaned = []
    const topicsHealed = []
    let checked = 0
    const report = () => ({ checked, warned, healed, skipped, orphaned, topicsHealed })

    // Ensure any active build/review is registered in stallWatch
    for (const [todoId, active] of activeBuilds.entries()) {
      if (!stallWatch.has(todoId)) watchStall(todoId, active.sessionId, 'building')
    }
    for (const [todoId, active] of activeReviews.entries()) {
      if (!stallWatch.has(todoId)) watchStall(todoId, active.sessionId, 'reviewing')
    }

    for (const [todoId, entry] of [...stallWatch.entries()]) {
      if (shuttingDown) return report()
      if (cancellingTodos.has(todoId) || runtime?.pendingCancellation?.(entry.sessionId)) continue
      const todo = db.getTodo(todoId)
      if (!todo || (todo.phase !== 'building' && todo.phase !== 'reviewing')) {
        forgetStall(todoId)
        continue
      }
      checked += 1

      // Sync latest activity & open tool count from runtime session if available
      const sess = runtime?.getSession?.(entry.sessionId)
      if (sess && typeof sess === 'object') {
        const sessAct = Number(sess.last_activity_at || 0)
        if (sessAct > entry.lastActivityAt) {
          const wasSuspicious = Boolean(entry.suspicious)
          entry.lastActivityAt = sessAct
          entry.suspicious = false
          entry.unknownSince = 0
          if (wasSuspicious) {
            emit('core.todo.stall.cleared', { todoId, sessionId: entry.sessionId, phase: entry.phase })
          }
        }
        if (sess.is_running === undefined || (sess.is_running === false && !settlingRuns.has(todoId) && !activeGates.has(todoId))) {
          if (!entry.unknownSince) entry.unknownSince = now
        } else {
          entry.unknownSince = 0
        }
      } else if (runtime?.getSession) {
        if (!entry.unknownSince) entry.unknownSince = now
      }

      const runtimeOpenTools = typeof sess?.open_tools === 'number' ? Number(sess.open_tools) : null
      const silentMs = Math.max(0, now - entry.lastActivityAt)
      if (runtimeOpenTools !== null && runtimeOpenTools === 0 && entry.openTools > 0 && silentMs >= cfg.warnMs) {
        entry.openTools = 0
        if (Array.isArray(entry.activeTools)) entry.activeTools = []
      }
      const openTools = runtimeOpenTools !== null ? Math.max(runtimeOpenTools, silentMs < cfg.warnMs ? entry.openTools : 0) : entry.openTools
      const effectiveWarnMs = openTools > 0 ? cfg.warnMs * STALL_TOOL_HEAL_FACTOR : cfg.warnMs
      const effectiveHealMs = openTools > 0 ? cfg.healMs * STALL_TOOL_HEAL_FACTOR : cfg.healMs
      const unknownStalled = entry.unknownSince > 0 && openTools === 0 && (now - entry.unknownSince) >= STALL_UNKNOWN_HEAL_MS && silentMs >= STALL_UNKNOWN_HEAL_MS
      const zeroOutputElapsed = zeroOutputElapsedMs(sess, entry, now)
      const zeroOutputTimedOut = Boolean(
        sess?.has_output === false
        && openTools === 0
        && !activeGates.has(todoId)
        && !settlingRuns.has(todoId)
        && zeroOutputElapsed >= cfg.firstResponseMs,
      )

      // 120s Zero-Output First-Response Fast-Fail: kills silent upstream retry storms (e.g. Hermes 600s 429 sleep)
      // in ~2 min, cools down the dead route, and immediately fails over to the next configured model.
      if (zeroOutputTimedOut) {
        const activeRun = entry.phase === 'reviewing' ? activeReviews.get(todoId) : activeBuilds.get(todoId)
        if (!activeRun) continue
        const activeAgent = activeRun.agentId ? db.getAgent(activeRun.agentId) : null
        const stopKind = entry.phase === 'reviewing' ? 'review' : 'build'
        markWatchdogStopping(entry.sessionId, stopKind, todoId, activeRun.dispatchId)
        try {
          const stopped = await stopStalledSession(entry.sessionId)
          if (shuttingDown) return report()
          if (cancellingTodos.has(todoId)) continue
          if (!stopped.ok) {
            skipped.push({ todoId, reason: 'stop_unconfirmed', error: stopped.error })
            continue
          }
          const stillActive = entry.phase === 'reviewing' ? activeReviews.get(todoId) : activeBuilds.get(todoId)
          const curAfterStop = db.getTodo(todoId)
          if (!stillActive || stillActive.dispatchId !== activeRun.dispatchId || !curAfterStop || curAfterStop.phase !== entry.phase) {
            continue
          }
          const postAuth = activeRun.runId ? runtime?.getAuthoritativeRunState?.(activeRun.runId) : null
          if (postAuth?.status === 'completed' || (activeRun.runId && db.hasAppliedSettlement(activeRun.runId))) {
            continue
          }
          const logHint = readRecentHermesErrorHint(now, activeAgent?.harness || '')
          const elapsedSec = Math.max(1, Math.round(zeroOutputElapsed / 1000))
          const diagMsg = `零首字超时（${elapsedSec}s 内未收到任何模型输出或工具调用）${logHint ? `；上游日志线索：${logHint}` : ''}`
          const hintFailure = classifyHarnessFailure({ message: logHint || diagMsg })
          const hintCls = resolveEffectiveModelFailure(logHint || diagMsg, hintFailure)
          const cooldownCat = quotaFailureKind(hintFailure, hintCls) === 'quota'
            ? QUOTA_COOLDOWN_CATEGORY
            : (hintCls.switchable ? hintCls.category : 'timeout')
          if (activeAgent && activeRun.configId) {
            db.recordConfigCooldown({ agentId: activeAgent.id, configId: activeRun.configId, category: cooldownCat, reason: diagMsg })
            if (cooldownCat === QUOTA_COOLDOWN_CATEGORY) syncQuotaPause(activeAgent, now)
          }
          forgetStall(todoId)
          if (entry.phase === 'reviewing') {
            activeReviews.delete(todoId)
            recordSupersededCardRun(activeRun, todoId, { stage: 'review', watchdogHealed: true, zeroOutput: true })
            if (activeAgent?.autoFallback) {
              const tried = mergeTriedConfigIds(activeRun.triedConfigIds, activeRun.configId)
              const fallback = selectNextFallbackConfig({
                agent: activeAgent,
                failedConfigId: activeRun.configId || '',
                cooldowns: db.listCooldownsForAgent(activeAgent.id),
                quotaSnapshots: db.listQuotaProviders(),
                avoidFamily: resolveTodoBuildModelInfo(curAfterStop)?.family || '',
                nowMs: now,
                excludeConfigIds: tried,
              })
              if (fallback) {
                db.appendTodoTimeline(todoId, `${diagMsg}，已冷却原线路并自动切换至 ${formatConfigLabel(fallback.config, fallback.index)} 重审`)
                healed.push(todoId)
                try {
                  await runIndependentReview({
                    todoId,
                    reviewerAgentId: activeAgent.id,
                    configId: fallback.config.id,
                    explicitConfig: true,
                    triedConfigIds: tried,
                  })
                  continue
                } catch {}
              }
            }
            if (shuttingDown) return report()
            const cur = db.getTodo(todoId)
            const failedPhase = cur && canTransition(cur.phase, 'BUILD_FAILED') ? transitionPhase(cur.phase, 'BUILD_FAILED') : 'failed'
            const failed = db.updateTodo(todoId, {
              phase: failedPhase,
              lastError: clampText(diagMsg, MAX_LAST_ERROR_CHARS),
              timeline: [...(cur?.timeline || []), { at: now, event: `独立审查${diagMsg}` }],
            })
            emit('core.todo.review.failed', { todo: failed, error: diagMsg, errorCode: hintFailure.code })
            await wakeManagingTopic(failed, 'review_failed', `独立审查${diagMsg}`)
            healed.push(todoId)
            await drainTodoQueue()
            continue
          }
          activeBuilds.delete(todoId)
          recordSupersededCardRun(activeRun, todoId, { stage: 'build', watchdogHealed: true, zeroOutput: true })
          if (activeAgent?.autoFallback) {
            const tried = mergeTriedConfigIds(activeRun.triedConfigIds, activeRun.configId)
            const fallback = selectNextFallbackConfig({
              agent: activeAgent,
              failedConfigId: activeRun.configId || '',
              cooldowns: db.listCooldownsForAgent(activeAgent.id),
              excludeConfigIds: tried,
            })
            if (fallback) {
              db.appendTodoTimeline(todoId, `${diagMsg}，已冷却原线路并自动切换至 ${formatConfigLabel(fallback.config, fallback.index)} 重跑`)
              healed.push(todoId)
              try {
                await startBuild({
                  todoId,
                  agentId: activeAgent.id,
                  configId: fallback.config.id,
                  explicitConfig: true,
                  triedConfigIds: tried,
                  withPlan: Boolean(activeRun.withPlan),
                  retryOf: activeRun,
                  fresh: true,
                  auto: true,
                })
                continue
              } catch {}
            }
          }
          if (shuttingDown) return report()
          const cur = db.getTodo(todoId)
          const failedPhase = cur && canTransition(cur.phase, 'BUILD_FAILED') ? transitionPhase(cur.phase, 'BUILD_FAILED') : 'failed'
          const failed = db.updateTodo(todoId, {
            phase: failedPhase,
            lastError: clampText(diagMsg, MAX_LAST_ERROR_CHARS),
            failedCount: Number(cur?.failedCount || 0) + 1,
            timeline: [...(cur?.timeline || []), { at: now, event: `构建${diagMsg}` }],
          })
          emit('core.todo.build.failed', { todo: failed, error: diagMsg, errorCode: hintFailure.code })
          await wakeManagingTopic(failed, 'build_failed', `构建${diagMsg}`)
          healed.push(todoId)
          await drainTodoQueue()
          continue
        } finally {
          clearWatchdogStopping(entry.sessionId, activeRun.dispatchId)
        }
      }

      // Soft threshold: mark suspicious + write timeline once; never stop or move the card.
      if (silentMs >= effectiveWarnMs && !entry.suspicious) {
        entry.suspicious = true
        entry.warnedAt = now
        const mins = Math.max(1, Math.round(silentMs / 60000))
        const toolsHint = Array.isArray(entry.activeTools) && entry.activeTools.length
          ? `（活跃工具：${entry.activeTools.slice(-3).join(', ')}）`
          : (openTools > 0 ? `（${openTools} 个工具执行中）` : '')
        db.appendTodoTimeline(todoId, `停滞看门狗软告警：${entry.phase === 'reviewing' ? '审查' : '构建'}会话已静默约 ${mins} 分钟${toolsHint}，标记为疑似停滞（stall.suspicious）`)
        emit('core.todo.stall.warn', { todoId, sessionId: entry.sessionId, silentMs, phase: entry.phase, openTools, activeTools: [...(entry.activeTools || [])] })
        warned.push(todoId)
      }

      // Hard threshold: confirmed stop within stallStopTimeoutMs (5s) + global cooldown (at most 1 card per pass/window).
      if (silentMs >= effectiveHealMs || unknownStalled) {
        if (autoHealInFlight || healed.length >= 1 || (lastAutoHealAt > 0 && (now - lastAutoHealAt) < cfg.cooldownMs)) {
          skipped.push({ todoId, reason: 'cooldown' })
          continue
        }
        autoHealInFlight = true
        const healedRunBefore = entry.phase === 'reviewing' ? activeReviews.get(todoId) : activeBuilds.get(todoId)
        const healStopKind = entry.phase === 'reviewing' ? 'review' : 'build'
        markWatchdogStopping(entry.sessionId, healStopKind, todoId, healedRunBefore?.dispatchId)
        try {
          const stopped = await stopStalledSession(entry.sessionId)
          if (shuttingDown) return report()
          if (cancellingTodos.has(todoId)) continue
          if (!stopped.ok) {
            if (!entry.stopFailNoted) {
              entry.stopFailNoted = true
              db.appendTodoTimeline(todoId, `停滞看门狗未移动卡片：宿主未确认已停止，保留运行状态（${stopped.error}）`)
              emit('core.todo.stall.stop_unconfirmed', { todoId, sessionId: entry.sessionId, error: stopped.error })
            }
            skipped.push({ todoId, reason: 'stop_unconfirmed', error: stopped.error })
            continue
          }
          const stillActive = entry.phase === 'reviewing' ? activeReviews.get(todoId) : activeBuilds.get(todoId)
          const curAfterStop = db.getTodo(todoId)
          if ((healedRunBefore && (!stillActive || stillActive.dispatchId !== healedRunBefore.dispatchId)) || !curAfterStop || curAfterStop.phase !== entry.phase) {
            continue
          }
          const healedRunCheck = stillActive || healedRunBefore
          const postHealAuth = healedRunCheck?.runId ? runtime?.getAuthoritativeRunState?.(healedRunCheck.runId) : null
          if (postHealAuth?.status === 'completed' || (healedRunCheck?.runId && db.hasAppliedSettlement(healedRunCheck.runId))) {
            continue
          }

          lastAutoHealAt = now
          const healedRun = stillActive || healedRunBefore
          if (sess?.has_output === false && healedRun?.agentId && healedRun?.configId) {
            db.recordConfigCooldown({
              agentId: healedRun.agentId,
              configId: healedRun.configId,
              category: 'timeout',
              reason: '停滞看门狗硬自愈（零输出静默超时），已对该线路施加冷却',
            })
          }
          healed.push(noteHealedForReopen(todoId, entry.phase, now)) // #64: returns todoId
          forgetStall(todoId)
          if (entry.phase === 'reviewing') {
            activeReviews.delete(todoId)
            recordSupersededCardRun(healedRun, todoId, { stage: 'review', watchdogHealed: true })
            const cur = db.getTodo(todoId)
            const nextPhase = cur && canTransition(cur.phase, 'CANCEL') ? transitionPhase(cur.phase, 'CANCEL') : 'review'
            const updated = db.updateTodo(todoId, {
              phase: nextPhase,
              timeline: [...(cur?.timeline || []), { at: now, event: '停滞看门狗硬自愈：已确认停止静默审查会话，退回待验收（review）' }],
            })
            emit('core.todo.stall.healed', { todo: updated, previousPhase: 'reviewing' })
            await wakeManagingTopic(updated, 'stall_healed', '静默审查会话已由看门狗停止并退回待验收')
          } else {
            activeBuilds.delete(todoId)
            recordSupersededCardRun(healedRun, todoId, { stage: 'build', watchdogHealed: true })
            const cur = db.getTodo(todoId)
            const nextPhase = cur && canTransition(cur.phase, 'CANCEL') ? transitionPhase(cur.phase, 'CANCEL') : 'todo'
            const updated = db.updateTodo(todoId, {
              phase: nextPhase,
              timeline: [...(cur?.timeline || []), { at: now, event: '停滞看门狗硬自愈：已确认停止静默构建会话，自动退回待办（工作树与分支已保留）' }],
            })
            emit('core.todo.stall.healed', { todo: updated, previousPhase: 'building' })
            await wakeManagingTopic(updated, 'stall_healed', '静默构建会话已由看门狗停止并退回待办（工作树已保留）')
          }
          await drainTodoQueue()
        } finally {
          clearWatchdogStopping(entry.sessionId, healedRunBefore?.dispatchId)
          autoHealInFlight = false
        }
      }
    }

    // #52 DB orphan scan. The loop above only sees runs this process registered (stallWatch / active maps). A card
    // the database still shows as building/reviewing/merging with NO in-memory run is an orphan: left by a process
    // that ran with startup reconciliation off, written by an external tool, or stranded in-process when a start
    // path threw after moving the card (e.g. runtime.run failing right after startBuild set phase=building).
    // Boundary with startup reconciliation: that one runs once at init with no age threshold (the dataDir lock
    // guarantees no other process owns those runs); this one runs every tick, never touches a tracked card, and
    // only acts once the card has had no write for healMs (so a start in progress is never mistaken for an orphan).
    // #59: narrow run-state projection on idx_todos_phase_updated (no diffs / build_chat / timeline JSON per tick);
    // the full row is read only for a parked candidate (deliverable) and inside interruptOrphanedRun.
    if (shuttingDown) return report()
    for (const t of db.listTodoRunStates({ phases: INTERRUPTIBLE_PHASES })) {
      if (shuttingDown) return report()
      if (isTrackedRun(t.id) || (parkedRuns.has(t.id) && isParkedForDeliverable(db.getTodo(t.id) || t))) continue
      checked += 1
      if (now - Number(t.updatedAt || 0) < cfg.healMs) continue
      const liveSession = [t.sessionId, t.reviewSessionId].find(sid => sid && runtime?.isRunning?.(sid))
      if (liveSession) {
        skipped.push({ todoId: t.id, reason: 'session_running', sessionId: liveSession })
        continue
      }
      const res = interruptOrphanedRun(t, ORPHANED_RUN)
      if (!res) continue
      orphaned.push(t.id)
      const updated = db.getTodo(t.id)
      if (updated) await wakeManagingTopic(updated, 'stall_healed', `${ORPHANED_RUN.reason}，已退回失败（工作树已保留）`)
    }
    if (orphaned.length) await drainTodoQueue()

    // #254 + #256: retry any previously lock-deferred topic and task-card settlement outbox rows before scanning for stalls.
    try { await flushPendingOutbox() } catch {}

    // Chief topic stall watchdog: prevents a wedged Chief session from permanently blocking topic_queue and wakeLedger.
    for (const [topicId, active] of [...activeTopicRuns.entries()]) {
      if (shuttingDown) return report()
      if (stoppingTopics.has(topicId) || runtime?.pendingCancellation?.(active.sessionId) || hasPendingTopicOutbox(topicId)) continue
      const authState = active.runId ? runtime?.getAuthoritativeRunState?.(active.runId) : null
      if (authState && (authState.status === 'completed' || authState.status === 'failed' || authState.status === 'stopped')) {
        await flushPendingTopicOutbox({ topicId }).catch(() => {})
        continue
      }
      let tEntry = topicStallWatch.get(topicId)
      if (!tEntry) {
        tEntry = { sessionId: active.sessionId, lastActivityAt: clock(), suspicious: false, warnedAt: 0 }
        topicStallWatch.set(topicId, tEntry)
      }
      const sess = runtime?.getSession?.(active.sessionId)
      if (!sess || (sess.last_activity_at === undefined && sess.is_running === undefined)) continue
      const sessAct = Number(sess.last_activity_at || 0)
      if (sessAct > tEntry.lastActivityAt) {
        tEntry.lastActivityAt = sessAct
        tEntry.suspicious = false
      }
      const silentMs = Math.max(0, now - tEntry.lastActivityAt)
      const topicZeroElapsed = zeroOutputElapsedMs(sess, tEntry, now)
      const topicZeroTimedOut = Boolean(sess?.has_output === false && topicZeroElapsed >= cfg.firstResponseMs)
      if (topicZeroTimedOut) {
        markWatchdogStopping(active.sessionId, 'topic', topicId, active.dispatchId)
        try {
          const stopped = await stopStalledSession(active.sessionId)
          if (shuttingDown) return report()
          if (!stopped.ok) continue
          let shouldDrain = false
          await serializeSessionEvent(active.sessionId, async () => {
            if (shuttingDown || stoppingTopics.has(topicId) || activeTopicRuns.get(topicId)?.dispatchId !== active.dispatchId) return
            const postAuth = active.runId ? runtime?.getAuthoritativeRunState?.(active.runId) : null
            if (postAuth?.status === 'completed' || postAuth?.stopIntent) return
            if (active.runId && db.hasAppliedSettlement(active.runId)) return
            const chief = active.agentId ? db.getAgent(active.agentId) : null
            const logHint = readRecentHermesErrorHint(now, chief?.harness || '')
            const elapsedSec = Math.max(1, Math.round(topicZeroElapsed / 1000))
            const diagMsg = `${active.executor?.agentName || '大总管'}零首字超时（${elapsedSec}s 内未收到任何模型响应）${logHint ? `；上游日志线索：${logHint}` : ''}`
            const hintFailure = classifyHarnessFailure({ message: logHint || diagMsg })
            const hintCls = resolveEffectiveModelFailure(logHint || diagMsg, hintFailure)
            const cooldownCat = quotaFailureKind(hintFailure, hintCls) === 'quota'
              ? QUOTA_COOLDOWN_CATEGORY
              : (hintCls.switchable ? hintCls.category : 'timeout')
            if (chief && active.configId) {
              db.recordConfigCooldown({ agentId: chief.id, configId: active.configId, category: cooldownCat, reason: diagMsg })
              if (cooldownCat === QUOTA_COOLDOWN_CATEGORY) syncQuotaPause(chief, now)
            }
            const retryWakeIds = collectMetaWakeIds(active)
            releaseTopicRun(topicId, 'pending')
            topicStallWatch.delete(topicId)
            const curTopic = db.getTopic(topicId)
            if (chief?.autoFallback && curTopic) {
              const tried = mergeTriedConfigIds(active.triedConfigIds, active.configId)
              const fallback = selectNextFallbackConfig({
                agent: chief,
                failedConfigId: active.configId,
                cooldowns: db.listCooldownsForAgent(chief.id),
                excludeConfigIds: tried,
              })
              if (fallback) {
                db.appendTopicMessage(topicId, {
                  role: 'system',
                  content: `${diagMsg}，已冷却原线路并自动切换至 ${formatConfigLabel(fallback.config, fallback.index)} 重试。`,
                  meta: { ...active.executor, kind: 'topic.stall.healed', silentMs: topicZeroElapsed, failover: true },
                })
                topicsHealed.push(topicId)
                try {
                  launchTopicTurn(curTopic, active.text, {
                    messageId: active.messageId,
                    overrideConfigId: fallback.config.id,
                    triedConfigIds: tried,
                    freshSession: true,
                    meta: active.executor || (retryWakeIds.length ? { wakeId: retryWakeIds[0], wakeIds: retryWakeIds } : {}),
                  })
                  if (active.runId) {
                    db.recordAppliedSettlement({
                      runId: active.runId, sessionId: active.sessionId, topicId, todoId: '', terminalKind: 'stopped',
                      result: { watchdogHealed: true, failover: true }, appliedAt: clock(),
                    })
                    settledRuns.add(active.runId)
                    try { runtime?.markOutboxApplied?.(active.runId, clock()) } catch {}
                  }
                  return
                } catch {}
              }
            }
            const healedMessage = db.appendTopicMessage(topicId, {
              role: 'system',
              content: `${diagMsg}，已中止当前请求并解锁队列。`,
              meta: { ...active.executor, kind: 'topic.stall.healed', silentMs: topicZeroElapsed },
            })
            settleTopicTurn(topicId, active)
            recordTopicFault(topicId, {
              error: diagMsg, errorCode: 'topic_stall_healed', runId: active.runId, sessionId: active.sessionId, messageId: healedMessage?.id,
            })
            if (active.runId) {
              db.recordAppliedSettlement({
                runId: active.runId, sessionId: active.sessionId, topicId, todoId: '', terminalKind: 'stopped',
                result: { watchdogHealed: true }, appliedAt: clock(),
              })
              settledRuns.add(active.runId)
              try { runtime?.markOutboxApplied?.(active.runId, clock()) } catch {}
            }
            emit('core.topic.stall.healed', { topicId, sessionId: active.sessionId, silentMs: topicZeroElapsed })
            topicsHealed.push(topicId)
            shouldDrain = true
          })
          if (shouldDrain && !stoppingTopics.has(topicId)) await drainTopicQueue(topicId)
          continue
        } finally {
          clearWatchdogStopping(active.sessionId, active.dispatchId)
        }
      }
      if (silentMs >= cfg.warnMs && !tEntry.suspicious) {
        tEntry.suspicious = true
        tEntry.warnedAt = now
        emit('core.topic.stall.warn', { topicId, sessionId: active.sessionId, silentMs })
      }
      if (silentMs >= cfg.healMs) {
        markWatchdogStopping(active.sessionId, 'topic', topicId, active.dispatchId)
        try {
          const stopped = await stopStalledSession(active.sessionId)
          if (shuttingDown) return report()
          if (!stopped.ok) continue
          let shouldDrain = false
          await serializeSessionEvent(active.sessionId, async () => {
            if (shuttingDown || stoppingTopics.has(topicId) || activeTopicRuns.get(topicId)?.dispatchId !== active.dispatchId) return
            const postAuth = active.runId ? runtime?.getAuthoritativeRunState?.(active.runId) : null
            if (postAuth?.status === 'completed' || postAuth?.stopIntent) return
            if (active.runId && db.hasAppliedSettlement(active.runId)) return
            releaseTopicRun(topicId, 'pending')
            topicStallWatch.delete(topicId)
            const mins = Math.max(1, Math.round(silentMs / 60000))
            const healedMessage = db.appendTopicMessage(topicId, {
              role: 'system',
              content: `${active.executor?.agentName || '大总管'}会话已静默约 ${mins} 分钟，停滞看门狗已自动中止并解锁队列。`,
              meta: { ...active.executor, kind: 'topic.stall.healed', silentMs },
            })
            settleTopicTurn(topicId, active)
            recordTopicFault(topicId, {
              error: `会话静默约 ${mins} 分钟，停滞看门狗已中止`, errorCode: 'topic_stall_healed',
              runId: active.runId, sessionId: active.sessionId, messageId: healedMessage?.id,
            })
            if (active.runId) {
              db.recordAppliedSettlement({
                runId: active.runId, sessionId: active.sessionId, topicId, todoId: '', terminalKind: 'stopped',
                result: { watchdogHealed: true }, appliedAt: clock(),
              })
              settledRuns.add(active.runId)
              try { runtime?.markOutboxApplied?.(active.runId, clock()) } catch {}
            }
            emit('core.topic.stall.healed', { topicId, sessionId: active.sessionId, silentMs })
            topicsHealed.push(topicId)
            shouldDrain = true
          })
          if (shouldDrain && !stoppingTopics.has(topicId)) await drainTopicQueue(topicId)
        } finally {
          clearWatchdogStopping(active.sessionId, active.dispatchId)
        }
      }
    }

    return report()
  }

  // ── #52 restart / orphan recovery ────────────────────────────────────────────────────────────────────────────
  // activeBuilds / activeReviews / inFlightMerges / stallWatch live only in memory. After any restart (launchd
  // KeepAlive, crash, manual, upgrade) the cards the database shows in these phases have no run behind them.
  const INTERRUPTIBLE_PHASES = Object.freeze(['building', 'reviewing', 'merging'])
  const RESTART_INTERRUPTION = Object.freeze({ code: 'KERNEL_RESTART_INTERRUPTED', reason: '内核重启，运行已中断' })
  const ORPHANED_RUN = Object.freeze({ code: 'RUN_ORPHANED', reason: '停滞看门狗：卡片处于运行阶段但内核没有对应运行（孤儿）' })

  // ── #55 run log tap (src/core/run-log-tap.mjs) ─────────────────────────────────────────────────────────────────
  // Fed by handleRuntimeEvent (first line after the event fields are read). Owner = the active build/review run of
  // a session; read-only on activeBuilds / activeReviews, never changes phase, queue, gate or review state.
  const runLogTap = createRunLogTap({
    db,
    runtime,
    materializeText: (todoId, text) => text.includes('](') ? materializeRunText(db.getTodo(todoId), text) : text,
    emit,
    clock,
    log,
    isDisposed: () => disposed,
    owner: sessionId => {
      for (const [todoId, a] of activeBuilds.entries()) if (a.sessionId === sessionId) return { todoId, src: 'build' }
      for (const [todoId, a] of activeReviews.entries()) if (a.sessionId === sessionId) return { todoId, src: 'review' }
      return null
    },
  })

  function isTrackedRun(todoId) {
    return activeBuilds.has(todoId) || activeReviews.has(todoId) || activeGates.has(todoId)
      || reservingBuilds.has(todoId) || (reservingReviews.get(todoId) || 0) > 0
      || inFlightMerges.has(todoId) || stallWatch.has(String(todoId))
      || settlingRuns.has(todoId) || todoOutboxInFlight.has(todoId) || hasPendingTodoOutbox(todoId)
  }

  // A parked card is a deliberate wait, not a lost run. Both the in-memory marker (set by the rejection, cleared by
  // any later run dispatch) and the DB state must agree, so a stale marker or a stale `deliverable` alone never hides
  // a card. Restart drops the marker on purpose: startup reconciliation owns those cards.
  function isParkedForDeliverable(todo) {
    return parkedRuns.has(todo.id) && todo.phase === 'building' && todo.deliverable?.delivered === false
  }

  // Move one interrupted card to `failed` (retryable via 继续重跑 / 全新重跑 / retry_merge) with an explicit error
  // code bound to lastError, and drop any residual run state. Worktree and branch are kept, never deleted.
  function interruptOrphanedRun(todo, { code, reason }) {
    const cur = db.getTodo(todo.id)
    if (!cur || !INTERRUPTIBLE_PHASES.includes(cur.phase)) return null
    // #130: a run with an unconfirmed stop is not orphaned: it keeps its card, worktree and slot until confirmation
    // (boot restores its owner first; the watchdog's orphan scan and any later caller land here).
    if ([cur.sessionId, cur.reviewSessionId].some(sid => sid && runtime?.pendingCancellation?.(sid))) return null
    const fromPhase = cur.phase
    const failEvent = fromPhase === 'merging' ? 'MERGE_FAILED' : 'BUILD_FAILED'
    const toPhase = canTransition(fromPhase, failEvent) ? transitionPhase(fromPhase, failEvent) : 'failed'
    const stage = fromPhase === 'reviewing' ? '独立审查' : (fromPhase === 'merging' ? '合入主分支' : '构建')
    // A building card whose deliverable had been rejected was waiting for message_todo, not mid-build: say so and
    // keep the original judgment reason instead of overwriting it.
    const rejectedDeliverable = fromPhase === 'building' && cur.deliverable?.delivered === false
    const rejectedNote = rejectedDeliverable
      ? `此前交付未通过：${cur.deliverable.reason || 'undelivered'}${cur.deliverable.hint ? `（${cur.deliverable.hint}）` : ''}`
      : ''
    const message = rejectedDeliverable ? `${reason}（${rejectedNote}）` : `${reason}（中断于${stage}阶段）`
    const failure = classifyHarnessFailure({ code, message })
    const storedError = clampText(message, MAX_LAST_ERROR_CHARS)
    if (fromPhase === 'building') holdBuildForRetry(cur, db.getBuildIntent(cur.id))
    if (fromPhase === 'reviewing') {
      // An older nudge could change the dispatch ID. Never let pending instructions
      // bypass the interrupted review, even when its two recorded IDs disagree.
      const queued = db.getTodoQueueItem(cur.id)
      if (queued?.resume?.keepPhase) holdBuildForRetry(cur, { dispatchId: reviewDispatchId(cur) })
    }
    activeBuilds.delete(cur.id)
    activeReviews.delete(cur.id)
    inFlightMerges.delete(cur.id)
    settlingRuns.delete(cur.id)
    parkedRuns.delete(cur.id)
    forgetStall(cur.id)
    const at = clock()
    const timeline = [...(cur.timeline || []), {
      at,
      event: `${reason}：${rejectedDeliverable ? `交付未通过（${cur.deliverable.reason || 'undelivered'}），${code === RESTART_INTERRUPTION.code ? '内核重启后' : ''}退回失败` : `${stage}未完成，卡片已退回失败`}${failure.remedy ? `（建议处置：${failure.remedy}）` : ''}`,
      kind: 'run.failed',
      error: storedError,
      errorCode: failure.code,
      remedy: failure.remedy,
      matchedRuleId: failure.matchedRuleId,
      interruptedPhase: fromPhase,
    }]
    if (cur.worktreePath || cur.branchName) {
      timeline.push({ at, event: `工作树与分支已保留，未删除：${[cur.worktreePath, cur.branchName].filter(Boolean).join(' / ')}` })
    }
    if (fromPhase === 'merging') {
      timeline.push({ at, event: '合入在途被中断：主仓可能残留未完成的合并或已产生合并提交，重试合入前请先核对 base 分支' })
    }
    const updated = db.updateTodo(cur.id, { phase: toPhase, lastError: storedError, timeline })
    emit('core.todo.interrupted', { todo: updated, previousPhase: fromPhase, errorCode: failure.code })
    return { todoId: cur.id, number: cur.number, fromPhase, toPhase, worktreePath: cur.worktreePath || '' }
  }

  function reviewDispatchId(todo) {
    return todo.timeline.findLast(e => e.reviewDispatchId)?.reviewDispatchId || db.getTodoQueueItem(todo.id)?.dispatchId
  }

  function todoHasChatForRun(todo, runId) {
    const rid = String(runId || '').trim()
    if (!todo || !rid) return false
    return Array.isArray(todo.buildChat) && todo.buildChat.some(m => m && m.runId === rid)
  }

  // #256 (OPT-5 Slice 2): Synchronous boot inspection & replay for pending task-card outbox rows (build / review / merge).
  // Runs BEFORE reconcileInterruptedRunsAtBoot so committed merge terminals settle immediately and committed build/review
  // terminals (plus legacy pre-outbox completed runs) are held out of KERNEL_RESTART_INTERRUPTED and replayed in boot async phase.
  function replayPendingTodoOutboxAtBootSync(errors) {
    const replayed = []
    const conflicts = []
    const heldTodoIds = new Set()
    const heldRunIds = new Set()
    const asyncQueue = []
    if (!runtime || typeof runtime.listPendingOutbox !== 'function') {
      return { replayed, conflicts, heldTodoIds, heldRunIds, asyncQueue }
    }
    try { runtime.flushPendingCommits?.() } catch {}
    const pending = runtime.listPendingOutbox()
    for (const entry of pending) {
      if (!entry.todoId || entry.topicId) continue
      try {
        const already = db.getAppliedSettlement(entry.runId)
        if (already) {
          try { runtime.markOutboxApplied?.(entry.runId, already.appliedAt) } catch {}
          continue
        }
        const ownership = resolveTodoOutboxOwner(entry)
        if (ownership.conflict) {
          const conflictInfo = {
            runId: entry.runId,
            sessionId: ownership.sessionId || entry.sessionId || '',
            todoId: entry.todoId,
            stage: ownership.stage,
            reason: ownership.reason,
            candidateTodoIds: ownership.candidateTodoIds || [entry.todoId],
            detectedAt: clock(),
          }
          outboxConflicts.set(entry.runId, conflictInfo)
          conflicts.push(conflictInfo)
          heldRunIds.add(entry.runId)
          heldTodoIds.add(entry.todoId)
          for (const cid of conflictInfo.candidateTodoIds) heldTodoIds.add(cid)
          continue
        }
        if (ownership.missing) {
          try { runtime.markOutboxApplied?.(entry.runId, clock()) } catch {}
          continue
        }
        if (ownership.superseded) {
          const at = clock()
          db.recordAppliedSettlement({
            runId: entry.runId,
            sessionId: ownership.sessionId || '',
            topicId: ownership.owner?.topicId || '',
            todoId: entry.todoId,
            terminalKind: entry.terminalKind,
            result: { stage: ownership.stage, superseded: true, reason: ownership.reason },
            appliedAt: at,
          })
          settledRuns.add(entry.runId)
          try { runtime.markOutboxApplied?.(entry.runId, at) } catch {}
          continue
        }
        const owner = ownership.owner
        // #130 fail-closed: keep failed/stopped build/review outbox pending while an unconfirmed stop is held on this session.
        const pendingCancel = (ownership.stage === 'build' || ownership.stage === 'review')
          && (entry.terminalKind === 'stopped' || entry.terminalKind === 'failed')
          && ownership.sessionId
          && runtime?.pendingCancellation?.(ownership.sessionId)
        if (pendingCancel) {
          heldTodoIds.add(owner.id)
          heldRunIds.add(entry.runId)
          if (!outboxHeldByStop.has(entry.runId)) {
            outboxHeldByStop.add(entry.runId)
            pendingCancel.then(() => {
              outboxHeldByStop.delete(entry.runId)
              return flushPendingTodoOutbox({ todoId: owner.id })
            }).catch(err => log?.warn?.('[core] deferred boot todo outbox after stop confirm failed', err))
          }
          continue
        }
        if (ownership.stage === 'merge') {
          const res = consumeMergeSettlementSync({
            todoId: owner.id,
            runId: entry.runId,
            outbox: entry,
            fromBoot: true,
          })
          if (res?.applied) {
            replayed.push({
              runId: entry.runId,
              todoId: owner.id,
              stage: 'merge',
              terminalKind: res.terminalKind || entry.terminalKind,
              phase: res.todo?.phase || '',
            })
          } else if (res?.deferred) {
            heldTodoIds.add(owner.id)
            heldRunIds.add(entry.runId)
            errors.push({ todoId: owner.id, runId: entry.runId, error: res.error || 'todo merge outbox replay deferred' })
          }
          continue
        }
        // Build / review outbox: hold card out of KERNEL_RESTART_INTERRUPTED synchronously and replay in boot async phase.
        heldTodoIds.add(owner.id)
        heldRunIds.add(entry.runId)
        asyncQueue.push({
          entry,
          runId: entry.runId,
          ownerId: owner.id,
          sessionId: ownership.sessionId,
          stage: ownership.stage,
          legacy: false,
        })
      } catch (err) {
        errors.push({ todoId: entry.todoId, runId: entry.runId, error: String(err?.message || err) })
      }
    }

    // Legacy pre-outbox migration fallback: recover already-completed build/review runs from kernel.sqlite runs table
    // when no settlement_outbox row exists yet (pre-#256 DB), without misclassifying them as KERNEL_RESTART_INTERRUPTED.
    if (typeof runtime.getLatestRunForSession === 'function') {
      for (const t of db.listTodoRunStates({ phases: ['building', 'reviewing'] })) {
        if (heldTodoIds.has(t.id)) continue
        const stage = t.phase === 'reviewing' ? 'review' : 'build'
        const sid = stage === 'review' ? t.reviewSessionId : t.sessionId
        if (!sid || runtime?.pendingCancellation?.(sid)) continue
        try {
          const latestRun = runtime.getLatestRunForSession(sid)
          if (!latestRun || latestRun.status !== 'completed') continue
          if (latestRun.todoId && latestRun.todoId !== t.id) continue
          if (db.hasAppliedSettlement(latestRun.id)) continue
          const fullTodo = db.getTodo(t.id)
          if (!fullTodo || fullTodo.phase !== t.phase) continue
          if (stage === 'build' && fullTodo.deliverable?.delivered === false) continue
          if (todoHasChatForRun(fullTodo, latestRun.id)) continue
          if (Number(latestRun.endedAt || 0) < Number(fullTodo.updatedAt || 0) - 1000) continue
          heldTodoIds.add(t.id)
          heldRunIds.add(latestRun.id)
          asyncQueue.push({
            entry: null,
            runId: latestRun.id,
            ownerId: t.id,
            sessionId: sid,
            stage,
            legacy: true,
          })
        } catch (err) {
          errors.push({ todoId: t.id, error: String(err?.message || err) })
        }
      }
    }

    return { replayed, conflicts, heldTodoIds, heldRunIds, asyncQueue }
  }

  async function replayPendingTodoOutboxAtBootAsync(todoOutboxBoot, report) {
    if (!todoOutboxBoot?.asyncQueue?.length || shuttingDown || disposed) return
    for (const item of todoOutboxBoot.asyncQueue) {
      if (shuttingDown || disposed) break
      let autoMergePlan = null
      try {
        const res = await serializeTodoSettlement(item.ownerId, async () => {
          if (shuttingDown || disposed) return { skipped: true }
          todoOutboxInFlight.add(item.ownerId)
          try {
            if (item.stage === 'review') {
              const out = await consumeReviewSettlement({
                todoId: item.ownerId,
                runId: item.runId,
                sessionId: item.sessionId,
                outbox: item.entry,
                liveEvent: item.legacy ? { __terminalKind: 'completed' } : null,
                fromBoot: true,
              })
              if (out?.autoMergePlan) autoMergePlan = out.autoMergePlan
              return out
            }
            return await consumeBuildSettlement({
              todoId: item.ownerId,
              runId: item.runId,
              sessionId: item.sessionId,
              outbox: item.entry,
              liveEvent: item.legacy ? { __terminalKind: 'completed' } : null,
              fromBoot: true,
            })
          } finally {
            todoOutboxInFlight.delete(item.ownerId)
          }
        })
        if (res?.applied) {
          const rec = {
            runId: item.runId,
            todoId: item.ownerId,
            stage: item.stage,
            terminalKind: res.terminalKind || item.entry?.terminalKind || 'completed',
            phase: res.todo?.phase || '',
            ...(item.legacy ? { legacy: true } : {}),
          }
          report.outboxReplayed.push(rec)
          report.todoOutboxReplayed.push(rec)
        } else if (res?.deferred) {
          report.errors.push({ todoId: item.ownerId, runId: item.runId, error: res.error || 'todo outbox replay deferred' })
        }
        if (autoMergePlan && !shuttingDown) {
          await executeApprovedAutoMerge(autoMergePlan)
        }
      } catch (err) {
        report.errors.push({ todoId: item.ownerId, runId: item.runId, error: String(err?.message || err) })
      }
    }
  }

  // Synchronous part of startup reconciliation; runs inside createOrchestrator before any timer can tick.
  function reconcileInterruptedRunsAtBoot(todoOutboxBoot = null) {
    const interrupted = []
    const requeued = []
    const errors = []
    // The previous process reserved these dispatches but never handed them to the
    // runtime. Recover the exact row before reconciling already accepted runs.
    for (const row of db.listTodoQueue('preparing')) {
      try {
        const todo = db.getTodo(row.todoId)
        if (!todo || isTerminalPhase(todo.phase)) {
          db.removeTodoFromQueue(row.todoId)
          continue
        }
        const error = holdInvalidAssignment(todo, row)
        if (error) {
          errors.push({ todoId: todo.id, error })
          continue
        }
        if (todo.phase !== 'queued') db.updateTodo(todo.id, { phase: 'queued' })
        db.enqueueTodoBuild({ ...row, status: 'queued' })
        requeued.push(todo.id)
      } catch (err) {
        errors.push({ todoId: row.todoId, error: String(err?.message || err) })
      }
    }
    // askUser can leave a running gateway prompt behind in confirm. Restore both
    // session owners before any dispatch or cleanup, independently of card phase.
    for (const t of db.listTodoRunStates({ phases: TODO_PHASES })) {
      try {
        for (const [owners, sessionId] of [[activeBuilds, t.sessionId], [activeReviews, t.reviewSessionId]]) {
          if (!sessionId || !runtime?.pendingCancellation?.(sessionId)) continue
          const dispatchId = owners === activeReviews ? reviewDispatchId(db.getTodo(t.id)) : db.getBuildIntent(t.id)?.dispatchId
          owners.set(t.id, { sessionId, dispatchId: dispatchId || nextDispatchId(), recoveringStop: true })
        }
        if (activeBuilds.has(t.id) || activeReviews.has(t.id) || todoOutboxBoot?.heldTodoIds?.has(t.id) || !INTERRUPTIBLE_PHASES.includes(t.phase)) continue
        const res = interruptOrphanedRun(t, RESTART_INTERRUPTION)
        if (res) interrupted.push(res)
      } catch (err) {
        errors.push({ todoId: t.id, error: String(err?.message || err) })
      }
    }
    // Repair legacy queued cards whose original row was already removed before admission.
    const queuedIds = new Set(db.listTodoQueue().map(q => q.todoId))
    for (const t of db.listTodos({ phase: 'queued' })) {
      if (queuedIds.has(t.id)) continue
      try {
        if (t.projectId === db.getAdhocProject().id) requireAdhocAgent(t.agentId)
        // Older kernels could move a held rework to queued without releasing its row.
        const prior = db.getTodoQueueItem(t.id)
        if (prior?.status === 'held') {
          if (!(t.question?.answeredAt && t.question.answeredOptionId === 'continue' && t.review?.verdict === 'CHANGES_REQUESTED')) {
            db.updateTodo(t.id, { phase: 'review' })
            continue
          }
          db.enqueueTodoBuild({ ...prior, status: 'queued', dispatchId: nextDispatchId() })
        } else db.enqueueTodoBuild({ todoId: t.id, projectId: t.projectId })
        db.appendTodoTimeline(t.id, '内核重启对账：排队卡缺少队列记录，已重新入队')
        requeued.push(t.id)
      } catch (err) {
        errors.push({ todoId: t.id, error: String(err?.message || err) })
      }
    }
    return { at: clock(), interrupted, requeued, errors }
  }

  // #254 (OPT-5 Slice 1): Synchronous boot replay of unapplied kernel.sqlite settlement_outbox rows.
  // Runs BEFORE reconcileInterruptedTopicsAtBoot so committed replies, failed diagnoses, and stop-pause
  // intents are restored authoritatively (verified against runs.session_id) instead of being misclassified
  // as interrupted/stopped or attributed to a foreign pinned topic.
  function replayPendingTopicOutboxAtBoot(errors) {
    const replayed = []
    const conflicts = []
    const heldTopicIds = new Set()
    const heldRunIds = new Set()
    if (!runtime || typeof runtime.listPendingOutbox !== 'function') {
      return { replayed, conflicts, heldTopicIds, heldRunIds }
    }
    try { runtime.flushPendingCommits?.() } catch {}
    const pending = runtime.listPendingOutbox()
    for (const entry of pending) {
      if (!entry.topicId) continue
      try {
        const already = db.getAppliedSettlement(entry.runId)
        if (already && (!entry.payload?.stopIntent || already.result?.stopIntentApplied)) {
          try { runtime.markOutboxApplied?.(entry.runId, already.appliedAt) } catch {}
          continue
        }
        const ownership = resolveTopicOutboxOwner(entry)
        if (ownership.conflict) {
          const conflictInfo = {
            runId: entry.runId,
            sessionId: ownership.sessionId || entry.sessionId,
            reason: ownership.reason,
            candidateTopicIds: ownership.candidateTopicIds || [],
            detectedAt: clock(),
          }
          outboxConflicts.set(entry.runId, conflictInfo)
          conflicts.push(conflictInfo)
          heldRunIds.add(entry.runId)
          if (entry.topicId) heldTopicIds.add(entry.topicId)
          for (const cid of conflictInfo.candidateTopicIds) heldTopicIds.add(cid)
          continue
        }
        if (ownership.missing) {
          try { runtime.markOutboxApplied?.(entry.runId, clock()) } catch {}
          continue
        }
        const owner = ownership.owner
        // #130 fail-closed: if the session still holds an unconfirmed stop after reboot, keep failed/stopped outbox
        // pending until user confirms via confirm-topic-stopped (while clearing stale running=1 so UI is not wedged).
        const pendingCancel = (entry.terminalKind === 'stopped' || entry.terminalKind === 'failed')
          && runtime?.pendingCancellation?.(ownership.sessionId)
        if (pendingCancel) {
          heldTopicIds.add(owner.id)
          heldRunIds.add(entry.runId)
          if (owner.running) {
            try { db.updateTopic(owner.id, { running: false }) } catch {}
          }
          if (!outboxHeldByStop.has(entry.runId)) {
            outboxHeldByStop.add(entry.runId)
            pendingCancel.then(() => {
              outboxHeldByStop.delete(entry.runId)
              return flushPendingTopicOutbox({ topicId: owner.id })
            }).catch(err => log?.warn?.('[core] deferred boot outbox after stop confirm failed', err))
          }
          continue
        }
        const res = consumeTopicSettlementSync({
          topicId: owner.id,
          runId: entry.runId,
          sessionId: ownership.sessionId,
          outbox: entry,
          fromBoot: true,
        })
        if (res?.applied || res?.stopApplied) {
          replayed.push({
            runId: entry.runId,
            topicId: owner.id,
            sessionId: ownership.sessionId,
            terminalKind: res.terminalKind || entry.terminalKind,
            stopIntent: Boolean(entry.payload?.stopIntent),
          })
        } else if (res?.deferred) {
          heldTopicIds.add(owner.id)
          heldRunIds.add(entry.runId)
          errors.push({ topicId: owner.id, runId: entry.runId, error: res.error || 'outbox replay deferred' })
        }
      } catch (err) {
        errors.push({ topicId: entry.topicId, runId: entry.runId, error: String(err?.message || err) })
      }
    }
    return { replayed, conflicts, heldTopicIds, heldRunIds }
  }

  // #63: topic side of the same boot reconciliation. `topics.running` / `active_run_id` are DB columns but the run
  // behind them lives only in activeTopicRuns (memory). A residual running=1 makes sendTopicMessage queue every new
  // message forever (nothing in a fresh process ever drains it), so the topic goes silently dead. Runs inside the
  // synchronous boot phase, before the RPC/HTTP layer can deliver any message; a topic this process already tracks
  // is never touched. Queued messages are left in place (not auto-launched); the system message reports how many.
  function reconcileInterruptedTopicsAtBoot(errors, outboxBoot = null) {
    const reset = []
    for (const topic of db.listTopics({ includeArchived: true })) {
      if (activeTopicRuns.has(topic.id)) continue
      if (outboxBoot?.heldTopicIds?.has(topic.id)) continue
      if (!topic.running && !topic.activeRunId) continue
      try {
        // #254: consult kernel.sqlite authoritative runs table before attributing topic.activeRunId.
        if (topic.activeRunId && runtime?.getRun) {
          const authRun = runtime.getRun(topic.activeRunId)
          if (authRun?.sessionId && !topicOwnsSession(topic, authRun.sessionId)) {
            // Foreign run reference (cross-session duplicate): clear stale pointer without emitting a second terminal for authRun.id.
            settleTopicModelSelection(topic.id, { running: false, activeRunId: '' })
            log?.warn?.('[core] cleared foreign activeRunId at boot', {
              topicId: topic.id, activeRunId: topic.activeRunId, runSessionId: authRun.sessionId, topicSessionId: topic.sessionId,
            })
            continue
          }
          if (db.hasAppliedSettlement(topic.activeRunId)) {
            // Already settled idempotently (e.g. via outbox replay or prior boot): clear residual flag without duplicate message.
            settleTopicModelSelection(topic.id, { running: false, activeRunId: '' })
            continue
          }
          if (authRun && authRun.status === 'completed' && topicOwnsSession(topic, authRun.sessionId)) {
            // Legacy/pre-outbox fallback: runtime already committed completed — restore reply instead of marking interrupted.
            consumeTopicSettlementSync({
              topicId: topic.id,
              runId: authRun.id,
              sessionId: authRun.sessionId,
              liveEvent: { __terminalKind: 'completed' },
              fromBoot: true,
            })
            continue
          }
        }
        const wasRunning = Boolean(topic.running)
        settleTopicModelSelection(topic.id, { running: false, activeRunId: '' }) // #68 promote a pending model choice
        const pendingQueue = db.listTopicQueue(topic.id).length
        if (wasRunning) {
          // #130: a turn this kernel cannot confirm stopped (its in-flight record became an unconfirmed stop) keeps the
          // topic holding: new messages only queue until the user confirms. Say so instead of "ready to send".
          const stopUnconfirmed = topicStopPending(topic)
          const queueNote = pendingQueue > 0
            ? `队列中仍有 ${pendingQueue} 条待处理消息，${stopUnconfirmed ? '确认后按序发送' : '下一轮结束后按序继续'}。`
            : ''
          db.appendTopicMessage(topic.id, {
            role: 'system',
            content: stopUnconfirmed
              ? `上次运行已随内核中断（未正常收尾），原回合的停止仍待确认：新消息只进队列，请先在话题中「确认已停止」。${queueNote}`
              : `上次运行已随内核中断（未正常收尾），话题已恢复为可发送状态。${queueNote}`,
            meta: { kind: 'run_interrupted', reason: 'kernel_restart', previousRunId: topic.activeRunId || '', pendingQueue, stopUnconfirmed },
          })
        }
        reset.push({ topicId: topic.id, wasRunning, previousRunId: topic.activeRunId || '', pendingQueue })
      } catch (err) {
        errors.push({ topicId: topic.id, error: String(err?.message || err) })
      }
    }
    return reset
  }

  function summarizeStartupRecovery(report) {
    if (!report) return null
    if (report.skipped) return { skipped: true }
    return {
      at: report.at,
      interrupted: report.interrupted?.length || 0,
      requeued: report.requeued?.length || 0,
      topicsReset: report.topicsReset?.length || 0,
      outboxReplayed: report.outboxReplayed?.length || 0,
      todoOutboxReplayed: report.todoOutboxReplayed?.length || 0,
      outboxConflicts: report.outboxConflicts?.length || 0,
      errors: report.errors?.length || 0,
      // #64: { wakesRequeued, resumesScheduled, resumeLimitReached } from the autonomy boot step; null = switch off.
      autonomy: report.autonomy || null,
    }
  }

  let bootRecoveryReport = null

  async function confirmInterruptedStops(now, a, report = null) {
    const checks = []
    for (const owners of [activeBuilds, activeReviews]) {
      for (const [todoId, owner] of owners) {
        if (!owner.recoveringStop || owner.nextCheck > now || cancellingTodos.has(todoId)) continue
        owner.nextCheck = now + a.restartResumeBaseMs
        checks.push((async () => {
          const confirmed = await runtime.waitForStop(owner.sessionId)
          if (shuttingDown || owners.get(todoId) !== owner || cancellingTodos.has(todoId)) return
          if (!confirmed) {
            if (!owner.observingStop) {
              const pending = runtime.pendingCancellation(owner.sessionId)
              if (pending) {
                owner.observingStop = true
                pending.then(async () => {
                  if (shuttingDown || owners.get(todoId) !== owner || cancellingTodos.has(todoId)) return
                  if (hasPendingTodoOutbox(todoId)) {
                    owners.delete(todoId)
                    await flushPendingTodoOutbox({ todoId })
                    return
                  }
                  releaseInterruptedStop(owners, todoId, getAutonomy(), clock())
                  return drainTodoQueue()
                }).catch(err => log?.warn?.('[core] stop recovery failed', err))
              }
            }
            if (report) {
              const status = runtime.stopStatus?.(owner.sessionId)
              db.appendTodoTimeline(todoId, `内核重启后无法确认原回合已结束，保留任务和工作树，暂停自动续跑${status?.held?.length ? `：${unconfirmedStopText(status)}` : ''}。${UNCONFIRMED_STOP_HINT}`)
            }
            return
          }
          releaseInterruptedStop(owners, todoId, a, now, report)
        })())
      }
    }
    await Promise.all(checks)
  }

  function releaseInterruptedStop(owners, todoId, a, now, report) {
    owners.delete(todoId)
    if (activeBuilds.has(todoId) || activeReviews.has(todoId)) return
    const interrupted = interruptOrphanedRun({ id: todoId }, RESTART_INTERRUPTION)
    if (!interrupted) return
    report?.interrupted.push(interrupted)
    if (a.enabled && a.restartResume) {
      const result = scheduleRestartResume(db.getTodo(todoId), a, now)
      if (report?.autonomy && result === 'scheduled') report.autonomy.resumesScheduled++
    }
  }

  function runStartupRecovery() {
    if (startupRecovery === false) {
      bootRecoveryReport = { skipped: true }
      return Promise.resolve({ skipped: true, interrupted: [], requeued: [], topicsReset: [], outboxReplayed: [], todoOutboxReplayed: [], outboxConflicts: [], errors: [], drained: 'skipped' })
    }
    // #256 (OPT-5 Slice 2): inspect/replay pending task-card outbox rows BEFORE reconcileInterruptedRunsAtBoot
    // so committed merge/build/review results are never misclassified as KERNEL_RESTART_INTERRUPTED.
    const preBootErrors = []
    let todoOutboxBoot = { replayed: [], conflicts: [], heldTodoIds: new Set(), heldRunIds: new Set(), asyncQueue: [] }
    try {
      todoOutboxBoot = replayPendingTodoOutboxAtBootSync(preBootErrors)
    } catch (err) {
      preBootErrors.push({ error: String(err?.message || err) })
    }
    let report
    try {
      report = reconcileInterruptedRunsAtBoot(todoOutboxBoot)
    } catch (err) {
      report = { at: clock(), interrupted: [], requeued: [], errors: [{ error: String(err?.message || err) }] }
    }
    if (preBootErrors.length) report.errors.unshift(...preBootErrors)
    try {
      syncWorkJournal()
    } catch (err) {
      report.errors.push({ error: String(err?.message || err) })
    }
    // #254 (OPT-5 Slice 1): replay pending topic outbox rows first (runs.session_id ownership verified).
    let outboxBoot = { replayed: [], conflicts: [], heldTopicIds: new Set(), heldRunIds: new Set() }
    try {
      outboxBoot = replayPendingTopicOutboxAtBoot(report.errors)
      report.outboxReplayed = [...outboxBoot.replayed, ...todoOutboxBoot.replayed]
      report.todoOutboxReplayed = [...todoOutboxBoot.replayed]
      report.outboxConflicts = [...outboxBoot.conflicts, ...todoOutboxBoot.conflicts]
    } catch (err) {
      report.outboxReplayed = [...todoOutboxBoot.replayed]
      report.todoOutboxReplayed = [...todoOutboxBoot.replayed]
      report.outboxConflicts = [...todoOutboxBoot.conflicts]
      report.errors.push({ error: String(err?.message || err) })
    }
    // #63: topics reconcile in their own guard so a topic-side failure never discards the card report (and vice versa).
    try {
      report.topicsReset = reconcileInterruptedTopicsAtBoot(report.errors, outboxBoot)
    } catch (err) {
      report.topicsReset = []
      report.errors.push({ error: String(err?.message || err) })
    }
    // #64: autonomy side of the same boot (own guard): wakes whose carrying turn died go back to pending, cards
    // failed by KERNEL_RESTART_INTERRUPTED get a backed-off automatic retry_continue scheduled. null = switch off.
    try {
      report.autonomy = reconcileAutonomyAtBoot()
    } catch (err) {
      report.autonomy = null
      report.errors.push({ error: String(err?.message || err) })
    }
    bootRecoveryReport = report
    if (report.interrupted.length || report.requeued.length || report.topicsReset.length || report.errors.length) {
      log?.warn?.('[core] startup recovery: reconciled cards/topics left by the previous process', {
        interrupted: report.interrupted.map(x => `#${x.number} ${x.fromPhase}->${x.toPhase}`),
        requeued: report.requeued.length,
        topicsReset: report.topicsReset.length,
        errors: report.errors.length,
      })
    }
    // Never rejects (#48: no dropped rejection). Deferred one macrotask so the caller finishes wiring
    // the engine (main.mjs assigns `core` before runtime events of the drained builds can arrive).
    return (async () => {
      if (todoOutboxBoot.asyncQueue.length > 0) {
        await new Promise(r => setImmediate(r))
        if (!shuttingDown && !disposed) {
          await replayPendingTodoOutboxAtBootAsync(todoOutboxBoot, report)
          bootRecoveryReport = report
        }
      }
      if (!drainOnStartup) return { ...report, drained: 'skipped' }
      if (todoOutboxBoot.asyncQueue.length === 0) await new Promise(r => setImmediate(r))
      if (shuttingDown) return { ...report, drained: 'skipped' }
      try {
        await confirmInterruptedStops(clock(), getAutonomy(), report)
        if (shuttingDown) return { ...report, drained: 'skipped' }
        const started = await drainTodoQueue()
        return { ...report, drained: started.length }
      } catch (err) {
        log?.warn?.('[core] startup recovery: drainTodoQueue failed', { error: String(err?.message || err) })
        return { ...report, drained: 0, drainError: String(err?.message || err) }
      }
    })()
  }

  // ── #64 autonomy loops ──────────────────────────────────────────────────────────────────────────────────────
  // Six bounded loops that keep a chain moving without a person: the wake ledger (resend a wake that did not land),
  // gate resweep (wake an idle Chief again when a card sits at its gate), stall resweep (wake it when the watchdog
  // judged a worker silent), heal reopen (start a card again after the watchdog healed it), restart resume
  // (automatic retry_continue of cards failed by KERNEL_RESTART_INTERRUPTED) and detached launch (queue rows left
  // when a drain pass's 120 s handle ended start under a new handle). Every loop: own switch under one master switch,
  // a per-card/per-gate limit, a cooldown or time bucket, and one timeline line when it gives up. Master switch off →
  // none of them runs and every touched path takes its previous branch. Settings live in kv_state (user RPC only;
  // no MCP tool can change them). Ticks ride the existing poll loop (schedulePollMs / watchdogPollMs).
  const AUTONOMY_KV_KEY = 'autonomy_settings'
  const MINUTE_MS = 60 * 1000
  const AUTONOMY_LIMITS = Object.freeze({
    // [default, min, max]
    wakeResendMs: [RUN_TIMEOUT_MS, RUN_TIMEOUT_MS, 60 * MINUTE_MS],
    wakeMaxAttempts: [3, 1, 10],
    gateResweepMs: [10 * MINUTE_MS, MINUTE_MS, 24 * 60 * MINUTE_MS],
    gateResweepMax: [2, 1, 10],
    stallResweepMs: [10 * MINUTE_MS, MINUTE_MS, 24 * 60 * MINUTE_MS],
    stallResweepMax: [2, 1, 10],
    healReopenMax: [2, 1, 10],
    healReopenCooldownMs: [5 * MINUTE_MS, 0, 24 * 60 * MINUTE_MS],
    restartResumeMax: [3, 1, 10],
    restartResumeBaseMs: [MINUTE_MS, 1000, 60 * MINUTE_MS],
    restartResumeWindowMs: [24 * 60 * MINUTE_MS, MINUTE_MS, 7 * 24 * 60 * MINUTE_MS],
  })
  const AUTONOMY_SWITCHES = Object.freeze(['enabled', 'wakeLedger', 'gateResweep', 'stallResweep', 'healReopen', 'restartResume', 'detachedLaunch'])
  const AUTONOMY_LOOPS = Object.freeze(['wakeLedger', 'gateResweep', 'stallResweep', 'healReopen', 'restartResume', 'detachedLaunch'])
  // Builds started by the loops below can only outlive this process when an engine is attached and the process
  // serves (main.mjs passes drainOnStartup=false for --rpc and --no-engine); otherwise no loop launches anything.
  const launchCapable = drainOnStartup !== false
  const pendingReopens = new Map() // todoId -> { from: 'building'|'reviewing', healedAt }
  const restartResumes = new Map() // todoId -> { interruptedAt, error, attempt, dueAt }
  const detachedRows = new Map() // todoId -> { handleId, at }
  const loopStats = Object.fromEntries(AUTONOMY_LOOPS.map(k => [k, { runs: 0, lastAt: 0, lastResult: '' }]))
  let autonomyTickInFlight = false
  let launchHandleSeq = 0

  function normalizeAutonomy(raw) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const out = {}
    for (const k of AUTONOMY_SWITCHES) out[k] = src[k] === undefined || src[k] === null ? true : Boolean(src[k])
    for (const [k, [def, min, max]] of Object.entries(AUTONOMY_LIMITS)) {
      const n = Math.floor(Number(src[k]))
      out[k] = Number.isFinite(n) && src[k] !== null && src[k] !== '' ? Math.min(max, Math.max(min, n)) : def
    }
    return out
  }

  function getAutonomy() {
    return normalizeAutonomy(db.getKv(AUTONOMY_KV_KEY, {}))
  }

  function saveAutonomy(patch = {}) {
    const src = patch && typeof patch === 'object' ? patch : {}
    const known = Object.fromEntries(Object.entries(src).filter(([k]) => AUTONOMY_SWITCHES.includes(k) || Object.hasOwn(AUTONOMY_LIMITS, k)))
    const next = normalizeAutonomy({ ...getAutonomy(), ...known })
    db.setKv(AUTONOMY_KV_KEY, next)
    return next
  }

  function loopOn(name, a = getAutonomy()) {
    return Boolean(a.enabled && a[name])
  }

  // A resweep (explicit time-bucketed key) always goes through the ledger: its dedupe needs the row.
  function wakeLedgerActive(hasExplicitKey = false) {
    const a = getAutonomy()
    return Boolean(a.enabled && (a.wakeLedger || hasExplicitKey))
  }

  function detachedLaunchActive() {
    return launchCapable && loopOn('detachedLaunch')
  }

  function noteLoop(name, result) {
    const s = loopStats[name]
    if (!s) return
    s.runs += 1
    s.lastAt = clock()
    s.lastResult = String(result || '').slice(0, 300)
  }

  // Last moment the card moved by anything but these loops (their own timeline lines carry kind autonomy.*).
  function cardActivityAt(todo) {
    let at = Number(todo?.createdAt || 0)
    for (const e of todo?.timeline || []) {
      if (!e || typeof e !== 'object') continue
      if (String(e.kind || '').startsWith('autonomy.')) continue
      if (Number(e.at) > at) at = Number(e.at)
    }
    return at
  }

  function timelineKinds(todo, kind, sinceMs = 0) {
    return (todo?.timeline || []).filter(e => e && e.kind === kind && Number(e.at || 0) >= sinceMs)
  }

  // Timeline lines of these loops carry the kernel clock and their kind (cardActivityAt skips them).
  function noteCard(todoId, event, extra = {}) {
    return db.appendTodoTimeline(todoId, event, { at: clock(), ...extra })
  }

  // One line per card, kind and episode (the episode is the moment the stuck state began).
  function noteOnce(todoId, kind, event, episode = 0) {
    const cur = db.getTodo(todoId)
    const ep = String(episode)
    if (!cur || (cur.timeline || []).some(e => e && e.kind === kind && String(e.episode) === ep)) return false
    noteCard(todoId, event, { kind, episode: ep })
    return true
  }

  function managingTopicOf(todo) {
    const watch = db.getTodoWatch(todo.id)
    const topicId = watch?.topicId || todo.topicId
    return topicId ? db.getTopic(topicId) : null
  }

  // #130 + #254: a topic whose previous turn is unconfirmed or still has an unapplied outbox is not idle either.
  function chiefIdle(topic) {
    return Boolean(topic && !activeTopicRuns.has(topic.id) && !stoppingTopics.has(topic.id) && !topic.running && !topic.queuePaused
      && !topicStopPending(topic) && !topicCompacting(topic) && !hasPendingTopicOutbox(topic.id))
  }

  function hasOpenWake(todoId) {
    return db.listWakeLog(1, { status: ['pending', 'delivered'], todoId }).length > 0
  }

  // ---- wake ledger ----
  function wakeCarrier(wakeId) {
    for (const [topicId, run] of activeTopicRuns) {
      if (run.wakeId === wakeId || (Array.isArray(run.wakeIds) && run.wakeIds.includes(wakeId))) return topicId
    }
    return ''
  }

  // Only the chief owns activeRunId and pending topic model selections.
  function settleTopicTurn(topicId, active, patch = {}) {
    return active?.executor
      ? db.updateTopic(topicId, { running: false, ...patch })
      : settleTopicModelSelection(topicId, { running: false, activeRunId: '', ...patch })
  }

  // Carried wakes settle on completion, return to pending on failure, or drop on a manual stop.
  function releaseTopicRun(topicId, outcome) {
    const run = activeTopicRuns.get(topicId)
    activeTopicRuns.delete(topicId)
    const ids = collectMetaWakeIds(run)
    if (!ids.length) return
    const from = outcome === 'pending' ? ['delivered'] : ['pending', 'delivered']
    for (const wid of ids) db.updateWakeLog(wid, { status: outcome }, { from })
  }

  // Called by wakeManagingTopic for an AUTO topic with a runtime while the ledger is on (an explicit resweep key
  // forces the ledger: its dedupe needs the row). Switch off / non-AUTO topic: wakeManagingTopic keeps the plain
  // `sent` notification row exactly as before.
  async function deliverLedgeredWake({ todo, topic, trigger, detail = '', prompt, wakeKey = '', originRunId = '' }) {
    const summary = detail || `${todo.title} -> ${todo.phase}`
    // Event wakes key on the card write that caused them (a later event of the same kind is a new wake); resweeps
    // pass their bucketed key.
    const key = wakeKey || `${todo.phase}:${trigger}:${todo.id}:${Number(todo.updatedAt || 0)}`
    const row = db.appendWakeLog({ topicId: topic.id, todoId: todo.id, trigger, status: 'pending', summary, wakeKey: key, phase: todo.phase, at: clock() })
    if (row.duplicate) {
      noteLoop('wakeLedger', `去重：${key} 仍有未结算的投递，未重复发送`)
      return { topicId: topic.id, trigger, wakeKey: key, wakeId: row.id, duplicate: true }
    }
    emit('core.wake', { topicId: topic.id, todoId: todo.id, trigger, phase: todo.phase, wakeKey: key })
    await sendLedgeredWake(row, topic, prompt, { originRunId })
    return { topicId: topic.id, trigger, wakeKey: key, wakeId: row.id }
  }

  async function sendLedgeredWake(row, topic, prompt, { originRunId = '' } = {}) {
    db.updateWakeLog(row.id, { attempts: Number(row.attempts || 0) + 1, attemptedAt: clock() })
    try {
      const res = await sendTopicMessage({
        topicId: topic.id,
        content: prompt,
        meta: {
          automatedWake: true,
          trigger: row.trigger,
          todoId: row.todoId,
          expectedPhase: row.phase || '',
          ...(originRunId ? { originRunId } : {}),
          wakeKey: row.wakeKey,
          wakeId: row.id,
        },
      })
      // Launched now → delivered. Queued behind a running turn → stays pending; the resend pass marks it delivered
      // once the turn that carries it is under way (wakeCarrier).
      if (res && !res.queued) db.updateWakeLog(row.id, { status: 'delivered' }, { from: 'pending' })
      return res
    } catch (err) {
      log?.warn?.('[core] autopilot wake failed', { topicId: topic.id, todoId: row.todoId, wakeKey: row.wakeKey, error: String(err?.message || err) })
      return null
    }
  }

  // Resend pass. A pending row older than wakeResendMs (≥ the 120 s handle: no call that could still be delivering
  // it is alive) is sent again with the same key while the Chief is idle; attempts reaching wakeMaxAttempts → dropped
  // with one timeline line. A card that left the wake's phase settles it; a topic switched off AUTO drops it.
  async function tickWakeLedger(now, a) {
    let resent = 0
    let settled = 0
    let dropped = 0
    for (const row of db.listWakeLog(200, { status: 'pending' })) {
      if (shuttingDown) break
      if (!row.wakeKey) continue
      if (wakeCarrier(row.id)) { // launched from the topic queue or by a failover relaunch: under way
        db.updateWakeLog(row.id, { status: 'delivered' }, { from: 'pending' })
        continue
      }
      if (now - Number(row.attemptedAt || row.createdAt || 0) < a.wakeResendMs) continue
      const isTopicWake = !String(row.todoId || '').trim()
      const todo = isTopicWake ? null : db.getTodo(row.todoId)
      const topic = db.getTopic(row.topicId)
      if ((!isTopicWake && !todo) || !topic || !topic.autopilot || topic.archived) {
        db.updateWakeLog(row.id, { status: 'dropped' }, { from: 'pending' })
        dropped += 1
        continue
      }
      if (todo && row.phase && todo.phase !== row.phase) {
        db.updateWakeLog(row.id, { status: 'settled' }, { from: 'pending' })
        settled += 1
        continue
      }
      // Pause resend countdown cleanly while Chief is quota-paused or user paused the topic queue.
      const chiefForTopic = pickAgentByRole(topic.chiefAgentId || db.getSettings().chiefAgentId, 'chief')
      if (chiefForTopic && syncQuotaPause(chiefForTopic, now)) continue
      if (topic.queuePaused) continue
      if (row.attempts >= a.wakeMaxAttempts) {
        db.updateWakeLog(row.id, { status: 'dropped' }, { from: 'pending' })
        if (todo) noteCard(todo.id, `唤醒总管已投递 ${row.attempts} 次仍未被处理（${row.trigger}），停止补发，需人工介入`, { kind: 'autonomy.wake.dropped', wakeKey: row.wakeKey })
        dropped += 1
        continue
      }
      if (!chiefIdle(topic)) continue
      // The copy still waiting in the topic queue (e.g. a queue left by a restart, which is never auto-drained) is
      // replaced by this delivery, so the Chief gets the wake once.
      for (const q of db.listTopicQueue(topic.id)) {
        const qWakeIds = collectMetaWakeIds(q.meta)
        if (qWakeIds.length === 1 && qWakeIds[0] === row.id) db.cancelTopicQueueItem(q.id)
      }
      if (todo) {
        const project = db.getProject(todo.projectId)
        const agentName = todo.agentId ? (db.getAgent(todo.agentId)?.name || '') : ''
        const resendDrift = (row.trigger === 'merged' || row.trigger === 'completed' || isTerminalPhase(todo.phase))
          ? null
          : await readTodoBaseDrift(todo, project)
        noteCard(todo.id, `唤醒补发：上次投递未被处理，第 ${row.attempts + 1}/${a.wakeMaxAttempts} 次投递（${row.trigger}）`, { kind: 'autonomy.wake.resent', wakeKey: row.wakeKey })
        await sendLedgeredWake(row, topic, buildAutomatedWakePrompt({ trigger: row.trigger, todo, project, detail: row.summary, agentName, baseDrift: resendDrift }))
      } else {
        await sendLedgeredWake(row, topic, `[infinite-code 定时唤醒补发 | ${row.trigger}]\n${row.summary || '请跟进本话题定时任务。'}`)
      }
      resent += 1
    }
    const result = { resent, settled, dropped }
    if (resent || settled || dropped) noteLoop('wakeLedger', `补发 ${resent}，结算 ${settled}，放弃 ${dropped}`)
    return result
  }

  // ---- gate / stall resweep (one path, two sources) ----
  // Gate: a confirm/review card whose gate is the Chief's (or a review card waiting for a human merge), unchanged
  // for gateResweepMs. Stall: a building/reviewing card the stall watchdog marked suspicious (its silence verdict,
  // not a second detector). Both need: AUTO topic, idle Chief, no unsettled wake of the card. Key
  // `<phase>:chiefresweep|resweep:<todoId>:<floor(now / ms)>` fires at most once; at most `max` per card and phase
  // since the card last moved, then one timeline line and the loop leaves the card alone.
  async function resweepCard(todo, { kind, now, ms, max, since, detail }) {
    const topic = managingTopicOf(todo)
    if (!topic || topic.archived || !topic.autopilot || !chiefIdle(topic)) return 'chief_busy_or_manual'
    if (hasOpenWake(todo.id)) return 'wake_open'
    const tag = kind === 'gate' ? 'chiefresweep' : 'resweep'
    const prefix = `${todo.phase}:${tag}:${todo.id}:`
    const used = db.countWakeKeys(prefix, since)
    if (used >= max) {
      const label = kind === 'gate' ? '关口重扫' : '停滞重扫'
      noteOnce(todo.id, `autonomy.${tag}.limit`, `${label}已唤醒总管 ${used} 次，#${todo.number} 仍停在 ${todo.phase}，已达上限，停止自动重扫，需人工介入`, since)
      return 'limit'
    }
    const key = `${prefix}${Math.floor(now / ms)}`
    if (db.hasWakeKey(key)) return 'same_bucket'
    const res = await wakeManagingTopic(todo, kind === 'gate' ? 'gate_resweep' : 'stall_resweep', detail, { wakeKey: key })
    if (shuttingDown || !res || res.duplicate) return 'not_sent'
    const minutes = Math.max(1, Math.round((now - since) / MINUTE_MS))
    noteCard(
      todo.id,
      kind === 'gate'
        ? `关口重扫：#${todo.number} 在 ${todo.phase} 关口停留约 ${minutes} 分钟且总管空闲，已重新唤醒总管（第 ${used + 1}/${max} 次）`
        : `停滞重扫：#${todo.number} 在 ${todo.phase} 的执行会话静默约 ${minutes} 分钟（看门狗已判定疑似停滞），已唤醒总管处置（第 ${used + 1}/${max} 次）`,
      { kind: `autonomy.${tag}`, wakeKey: key },
    )
    return 'sent'
  }

  // listTodos reads whole rows (diff / chat JSON); the gate scan runs at most once a minute (buckets are ≥ 1 min).
  const GATE_SCAN_EVERY_MS = MINUTE_MS
  let lastGateScanAt = 0
  async function tickGateResweep(now, a) {
    if (lastGateScanAt && now - lastGateScanAt < GATE_SCAN_EVERY_MS && now >= lastGateScanAt) return { sent: 0, throttled: true }
    lastGateScanAt = now
    let sent = 0
    for (const phase of ['confirm', 'review', 'failed']) {
      if (shuttingDown) break
      for (const t of db.listTodos({ phase })) {
        if (shuttingDown) break
        const owner = gateOwnerFor(t)
        if (phase === 'confirm' && owner !== 'chief') continue
        if (phase === 'failed') {
          const isGateFail = Boolean(t.testGate?.executed && t.testGate.exitCode !== 0)
          if (!isGateFail || t.quotaBlockedAt || restartInterruption(t)) continue
        }
        if (t.question && !t.question.answeredAt) continue // waiting for the user's answer, not for the Chief
        if (activeBuilds.has(t.id) || activeReviews.has(t.id) || inFlightMerges.has(t.id) || settlingRuns.has(t.id)) continue
        const since = cardActivityAt(t)
        if (now - since < a.gateResweepMs) continue
        const detail = phase === 'failed'
          ? `卡片因测试门禁失败（exitCode=${t.testGate.exitCode}）停留约 ${Math.round((now - since) / MINUTE_MS)} 分钟，请总管评估后安排修复重跑`
          : owner === 'human'
            ? `卡片停在待验收关口约 ${Math.round((now - since) / MINUTE_MS)} 分钟，需人工放行合入；请提醒用户或说明阻塞原因`
            : `卡片停在${phase === 'confirm' ? '方案确认' : '待验收'}关口约 ${Math.round((now - since) / MINUTE_MS)} 分钟，请推进（确认方案 / 运行审查 / 合入 / 返工）`
        if (await resweepCard(t, { kind: 'gate', now, ms: a.gateResweepMs, max: a.gateResweepMax, since, detail }) === 'sent') sent += 1
      }
    }
    if (sent) noteLoop('gateResweep', `唤醒总管 ${sent} 次`)
    return { sent }
  }

  async function tickStallResweep(now, a) {
    let sent = 0
    for (const [todoId, entry] of [...stallWatch.entries()]) {
      if (shuttingDown) break
      if (!entry.suspicious) continue // the watchdog's own verdict (soft threshold), nothing re-judged here
      const t = db.getTodo(todoId)
      if (!t || (t.phase !== 'building' && t.phase !== 'reviewing')) continue
      if (gateOwnerFor(t) === 'human') continue
      const since = Number(entry.lastActivityAt || 0)
      if (now - since < a.stallResweepMs) continue
      const detail = `${t.phase === 'reviewing' ? '审查' : '构建'}会话静默约 ${Math.round((now - since) / MINUTE_MS)} 分钟（看门狗软告警），请判断是否需要发指令、取消或重跑`
      if (await resweepCard(t, { kind: 'stall', now, ms: a.stallResweepMs, max: a.stallResweepMax, since, detail }) === 'sent') sent += 1
    }
    if (sent) noteLoop('stallResweep', `唤醒总管 ${sent} 次`)
    return { sent }
  }

  // ---- heal reopen ----
  // Called by the watchdog's hard heal (returns todoId so the call sits in its `healed.push`).
  function noteHealedForReopen(todoId, from, now) {
    if (loopOn('healReopen')) pendingReopens.set(String(todoId), { from: from === 'reviewing' ? 'reviewing' : 'building', healedAt: now })
    return todoId
  }

  function reviewerQuotaPaused(todo) {
    const project = db.getProject(todo.projectId)
    const reviewer = pickAgentByRole(todo.reviewerAgentId || project?.reviewerAgentId || '', 'reviewer')
    if (!reviewer) return false
    return quotaGateStatus({ agent: reviewer, cooldowns: db.listCooldownsForAgent(reviewer.id), nowMs: clock() }).paused
  }

  // A card the watchdog healed back to todo (from building) / review (from reviewing) is started again under a new
  // handle: building → startBuild (continue the session the first time, a fresh session after that), reviewing →
  // a new independent review. Admission, queue (enqueueTodoBuild / QUEUE_ROW_CONFLICT), deploy redline and
  // quota_blocked all stay with startBuild. Not while the agent is quota-paused (not counted, retried next tick).
  async function tickHealReopen(now, a) {
    let reopened = 0
    for (const [todoId, p] of [...pendingReopens.entries()]) {
      if (shuttingDown) break
      const t = db.getTodo(todoId)
      const expected = p.from === 'reviewing' ? 'review' : 'todo'
      if (!t || t.phase !== expected || activeBuilds.has(todoId) || activeReviews.has(todoId) || db.getTodoQueueItem(todoId)) {
        pendingReopens.delete(todoId) // moved on by someone else
        continue
      }
      const done = timelineKinds(t, 'autonomy.heal_reopen')
      if (done.length >= a.healReopenMax) {
        noteOnce(todoId, 'autonomy.heal_reopen.limit', `停滞自愈后已自动重开 ${done.length} 次，已达自动重试上限，需人工介入`, p.healedAt)
        pendingReopens.delete(todoId)
        continue
      }
      const lastAt = done.reduce((m, e) => Math.max(m, Number(e.at || 0)), 0)
      if (lastAt && now - lastAt < a.healReopenCooldownMs) continue
      if (p.retryAfter && now < p.retryAfter) continue
      const paused = p.from === 'reviewing' ? reviewerQuotaPaused(t) : Boolean(quotaPauseForTodo(t))
      if (paused) {
        noteOnce(todoId, 'autonomy.heal_reopen.quota', '额度暂停中：停滞自愈后的自动重开推迟到暂停解除后', p.healedAt)
        continue
      }
      const n = done.length + 1
      const handle = newLaunchHandle()
      noteCard(todoId, `停滞自愈后自动重开（第 ${n}/${a.healReopenMax} 次，新句柄 ${handle.id}）：${p.from === 'reviewing' ? '重新发起独立审查' : (n === 1 ? '沿用原会话继续' : '新会话重跑')}`, { kind: 'autonomy.heal_reopen', handleId: handle.id })
      try {
        if (p.from === 'reviewing') {
          await runIndependentReview({ todoId })
        } else {
          await startBuild({
            todoId,
            fresh: n > 1 || isSessionUnsettled(t.sessionId),
            caller: 'kernel',
            auto: true,
            extraPrompt: '[自动重开] 上一轮执行会话长时间静默，已被停滞看门狗停止。请先检查工作树当前状态，再继续完成任务；不要重复已完成的步骤。',
          })
        }
        if (shuttingDown) break
        pendingReopens.delete(todoId)
        reopened += 1
      } catch (err) {
        if (shuttingDown) break
        const msg = clampText(String(err?.message || err), 300)
        noteCard(todoId, `停滞自愈后自动重开失败：${msg}`, { kind: 'autonomy.heal_reopen.failed' })
        const permanent = err?.code === 'QUOTA_BLOCKED' || err?.code === 'AGENT_DISPATCH_FORBIDDEN' || /部署红线|not found/i.test(msg)
        const nextFails = Number(p.failCount || 0) + 1
        if (permanent || nextFails >= 2) pendingReopens.delete(todoId)
        else pendingReopens.set(todoId, { ...p, failCount: nextFails, retryAfter: now + MINUTE_MS })
      }
    }
    if (reopened) noteLoop('healReopen', `自动重开 ${reopened} 张`)
    return { reopened, pending: pendingReopens.size }
  }

  // ---- restart resume ----
  const RESTART_MERGE_STAGE = '中断于合入主分支阶段'

  // The run.failed entry that put a card in `failed` because of a kernel restart, if that is still why it is failed.
  function restartInterruption(todo) {
    if (!todo || todo.phase !== 'failed') return null
    const tl = todo.timeline || []
    for (let i = tl.length - 1; i >= 0; i -= 1) {
      const e = tl[i]
      if (!e || e.kind !== 'run.failed') continue
      if (e.errorCode !== RESTART_INTERRUPTION.code || e.error !== todo.lastError) return null
      if (String(e.error || '').includes(RESTART_MERGE_STAGE)) return null // a cut merge is checked by hand (retry_merge)
      return { entry: e, index: i }
    }
    return null
  }

  function scheduleRestartResume(todo, a, now) {
    const found = restartInterruption(todo)
    if (!found) return 'not_interrupted'
    const { entry, index } = found
    const at = Number(entry.at || 0)
    if (now - at > a.restartResumeWindowMs) return 'too_old'
    // Ordered by position, not time: a resume written after this interruption means it was already handled.
    if ((todo.timeline || []).slice(index + 1).some(e => e && e.kind === 'autonomy.restart_resume')) return 'already_resumed'
    const attempt = timelineKinds(todo, 'autonomy.restart_resume').length + 1
    if (attempt > a.restartResumeMax) {
      noteOnce(todo.id, 'autonomy.restart_resume.limit', `重启后自动续跑已达上限（${a.restartResumeMax} 次），不再自动续跑，需人工介入（继续重跑 / 全新重跑）`, at)
      return 'limit'
    }
    const interruptedPhase = entry.interruptedPhase
      || (String(entry.error || '').includes('中断于独立审查阶段') ? 'reviewing' : 'building')
    restartResumes.set(todo.id, { interruptedAt: at, error: entry.error, interruptedPhase, attempt, dueAt: at + attempt * a.restartResumeBaseMs })
    return 'scheduled'
  }

  async function tickRestartResume(now, a) {
    let resumed = 0
    for (const [todoId, s] of [...restartResumes.entries()]) {
      if (shuttingDown) break
      const t = db.getTodo(todoId)
      if (!t || t.phase !== 'failed' || t.lastError !== s.error || activeBuilds.has(todoId) || activeReviews.has(todoId) || db.getTodoQueueItem(todoId)?.status === 'queued') {
        restartResumes.delete(todoId) // continued / changed by someone else
        continue
      }
      if (now < s.dueAt) continue
      const paused = s.interruptedPhase === 'reviewing' ? reviewerQuotaPaused(t) : Boolean(quotaPauseForTodo(t))
      if (paused) {
        noteOnce(todoId, 'autonomy.restart_resume.quota', '额度暂停中：重启后的自动续跑推迟到暂停解除后', s.interruptedAt)
        continue
      }
      const handle = newLaunchHandle()
      if (s.interruptedPhase === 'reviewing') {
        noteCard(todoId, `内核重启后自动续审（第 ${s.attempt}/${a.restartResumeMax} 次，退避 ${Math.round(s.attempt * a.restartResumeBaseMs / 1000)} 秒，新句柄 ${handle.id}）：重新发起独立审查`, { kind: 'autonomy.restart_resume', handleId: handle.id })
        try {
          await runIndependentReview({
            todoId,
            reviewerAgentId: t.reviewerAgentId || '',
            caller: 'kernel',
          })
          if (shuttingDown) break
          restartResumes.delete(todoId)
          resumed += 1
        } catch (err) {
          if (shuttingDown) break
          const msg = clampText(String(err?.message || err), 300)
          noteCard(todoId, `重启后自动续审失败：${msg}`, { kind: 'autonomy.restart_resume.failed' })
          const permanent = err?.code === 'QUOTA_BLOCKED' || err?.code === 'AGENT_DISPATCH_FORBIDDEN' || /部署红线|not found/i.test(msg)
          const nextFails = Number(s.failCount || 0) + 1
          if (permanent || nextFails >= 2) restartResumes.delete(todoId)
          else restartResumes.set(todoId, { ...s, failCount: nextFails, dueAt: now + MINUTE_MS })
        }
        continue
      }
      noteCard(todoId, `内核重启后自动续跑（第 ${s.attempt}/${a.restartResumeMax} 次，退避 ${Math.round(s.attempt * a.restartResumeBaseMs / 1000)} 秒，新句柄 ${handle.id}）：沿用原会话 / 工作树 / 分支继续`, { kind: 'autonomy.restart_resume', handleId: handle.id })
      try {
        await startBuild({
          todoId,
          fresh: false,
          caller: 'kernel',
          auto: true,
          restart: true,
        })
        if (shuttingDown) break
        restartResumes.delete(todoId)
        resumed += 1
      } catch (err) {
        if (shuttingDown) break
        const msg = clampText(String(err?.message || err), 300)
        noteCard(todoId, `重启后自动续跑失败：${msg}`, { kind: 'autonomy.restart_resume.failed' })
        const permanent = err?.code === 'QUOTA_BLOCKED' || err?.code === 'AGENT_DISPATCH_FORBIDDEN' || /部署红线|not found/i.test(msg)
        const nextFails = Number(s.failCount || 0) + 1
        if (permanent || nextFails >= 2) restartResumes.delete(todoId)
        else restartResumes.set(todoId, { ...s, failCount: nextFails, dueAt: now + MINUTE_MS })
      }
    }
    if (resumed) noteLoop('restartResume', `自动续跑 ${resumed} 张`)
    return { resumed, scheduled: restartResumes.size }
  }

  // ---- detached launch ----
  function newLaunchHandle(signal = null) {
    launchHandleSeq += 1
    const startedAt = clock()
    return { id: `lh-${startedAt.toString(36)}-${launchHandleSeq}`, startedAt, deadline: startedAt + RUN_TIMEOUT_MS, signal }
  }

  function launchHandleEnded(h) {
    return Boolean(h?.signal?.aborted) || clock() >= Number(h?.deadline || 0)
  }

  // drainTodoQueue's loop: one handle per pass (the caller's, or a new one); null with the loop off.
  function openDrainHandle(handle) {
    return detachedLaunchActive() ? (handle || newLaunchHandle()) : null
  }

  function drainHandleEnded(launch) {
    if (!launch || !launchHandleEnded(launch)) return false
    noteDetachedRows(launch)
    return true
  }

  function noteDetachedRows(handle) {
    for (const row of db.listTodoQueue()) {
      const t = db.getTodo(row.todoId)
      if (!t || (t.phase !== 'queued' && !row.resume?.keepPhase)) continue
      if (detachedRows.get(t.id)?.handleId === handle.id) continue
      detachedRows.set(t.id, { handleId: handle.id, at: clock() })
      noteCard(t.id, `发起本轮出队的调用句柄已结束（${handle.id}，${Math.round(RUN_TIMEOUT_MS / 1000)} 秒预算用尽），保持排队；下一轮由新句柄启动`, { kind: 'autonomy.detached', handleId: handle.id })
    }
    noteLoop('detachedLaunch', `句柄 ${handle.id} 已结束，${detachedRows.size} 张卡保持排队`)
  }

  async function tickDetachedLaunch() {
    if (!detachedRows.size) return { started: 0, waiting: 0 }
    const handle = newLaunchHandle()
    const started = await drainTodoQueue({ handle })
    if (shuttingDown) return { started: started.length, waiting: detachedRows.size }
    for (const todoId of [...detachedRows.keys()]) {
      if (!db.getTodoQueueItem(todoId)) detachedRows.delete(todoId)
    }
    noteLoop('detachedLaunch', `新句柄 ${handle.id} 启动 ${started.length} 张，仍排队 ${detachedRows.size} 张`)
    return { started: started.length, waiting: detachedRows.size }
  }

  // ---- boot + tick ----
  function reconcileAutonomyAtBoot() {
    const a = getAutonomy()
    if (!a.enabled) return null
    const now = clock()
    const out = { wakesRequeued: 0, resumesScheduled: 0, resumeLimitReached: 0 }
    if (a.wakeLedger) out.wakesRequeued = db.requeueDeliveredWakes()
    if (a.restartResume && launchCapable) {
      for (const t of db.listTodos({ phase: 'failed' })) {
        const r = scheduleRestartResume(t, a, now)
        if (r === 'scheduled') out.resumesScheduled += 1
        else if (r === 'limit') out.resumeLimitReached += 1
      }
    }
    if (out.wakesRequeued || out.resumesScheduled || out.resumeLimitReached) {
      log?.warn?.('[core] startup recovery: autonomy', out)
    }
    return out
  }

  async function tickAutonomy(now = clock()) {
    const idle = { ran: false }
    if (shuttingDown || !launchCapable || autonomyTickInFlight) return idle
    const a = getAutonomy()
    if (!a.enabled) return idle
    autonomyTickInFlight = true
    const out = { ran: true }
    const step = async (name, fn) => {
      if (shuttingDown) return
      if (!a[name]) { out[name] = { skipped: 'off' }; return }
      try {
        out[name] = await fn()
      } catch (err) {
        out[name] = { error: String(err?.message || err) }
        noteLoop(name, `出错：${String(err?.message || err)}`)
        log?.warn?.(`[core] autonomy ${name} failed`, { error: String(err?.message || err) })
      }
    }
    try {
      await confirmInterruptedStops(now, a)
      await step('restartResume', () => tickRestartResume(now, a))
      await step('healReopen', () => tickHealReopen(now, a))
      await step('detachedLaunch', () => tickDetachedLaunch())
      await step('wakeLedger', () => tickWakeLedger(now, a))
      await step('gateResweep', () => tickGateResweep(now, a))
      await step('stallResweep', () => tickStallResweep(now, a))
      return out
    } finally {
      autonomyTickInFlight = false
    }
  }

  function autonomyDiagnostics() {
    const a = getAutonomy()
    const on = name => Boolean(a.enabled && a[name])
    const card = id => {
      const t = db.getTodo(id)
      return t ? { todoId: t.id, number: t.number, title: t.title } : { todoId: id }
    }
    return {
      enabled: a.enabled,
      launchCapable,
      settings: a,
      loops: {
        wakeLedger: {
          on: on('wakeLedger'),
          resendAfterMs: a.wakeResendMs,
          maxAttempts: a.wakeMaxAttempts,
          counts: db.countWakeStatuses(),
          ...loopStats.wakeLedger,
        },
        gateResweep: { on: on('gateResweep'), bucketMs: a.gateResweepMs, maxPerGate: a.gateResweepMax, ...loopStats.gateResweep },
        stallResweep: { on: on('stallResweep'), bucketMs: a.stallResweepMs, maxPerStall: a.stallResweepMax, ...loopStats.stallResweep },
        healReopen: {
          on: on('healReopen'),
          max: a.healReopenMax,
          cooldownMs: a.healReopenCooldownMs,
          pending: [...pendingReopens.entries()].map(([id, p]) => {
            const used = timelineKinds(db.getTodo(id), 'autonomy.heal_reopen').length
            return { ...card(id), from: p.from, healedAt: p.healedAt, used, remaining: Math.max(0, a.healReopenMax - used) }
          }),
          ...loopStats.healReopen,
        },
        restartResume: {
          on: on('restartResume'),
          max: a.restartResumeMax,
          baseMs: a.restartResumeBaseMs,
          windowMs: a.restartResumeWindowMs,
          scheduled: [...restartResumes.entries()].map(([id, s]) => ({ ...card(id), attempt: s.attempt, dueAt: s.dueAt, remaining: Math.max(0, a.restartResumeMax - s.attempt + 1) })),
          ...loopStats.restartResume,
        },
        detachedLaunch: {
          on: on('detachedLaunch') && launchCapable,
          handleBudgetMs: RUN_TIMEOUT_MS,
          waiting: [...detachedRows.entries()].map(([id, d]) => ({ ...card(id), handleId: d.handleId, at: d.at })),
          ...loopStats.detachedLaunch,
        },
      },
      quotaPausedAgents: quotaGateSnapshot().length,
    }
  }

  // ---- #59 daily maintenance (rides the schedule poll timer; no thread / timer of its own) ----
  // At most once per MAINTENANCE_EVERY_MS (persisted in kv_state, so restarts don't re-run it): topic auto-archive,
  // then the retention cleanup.
  const MAINTENANCE_EVERY_MS = 24 * 60 * 60 * 1000
  const MAINTENANCE_KV = 'maintenance.daily'
  const LOG_ROTATE_BYTES = Math.max(1, Math.floor(Number(logRotateBytes)) || DEFAULT_LOG_ROTATE_BYTES)
  let maintenanceInFlight = false

  // #150 hygiene: logs (rotation + hard cap), backups, orphan worktrees, owned temp dirs; per-card temp cleanup on
  // terminal transitions. Cards listed by activeTodoIds are never cleaned; `preparing` pauses the orphan worktree pass.
  const hygieneService = createHygieneService({
    db, dataDir, workspaceDir, logDir, logRotateBytes: LOG_ROTATE_BYTES, log, clock,
    tempRoots: hygiene?.tempRoots || [],
    reportRoots: hygiene?.reportRoots || [],
    backupDirs: hygiene?.backupDirs || [],
    // Live runs + the active phases. Not the finalization / cancel locks: the card being finalized or cancelled is
    // exactly the one scheduling its cleanup (it runs after the caller returns), and its new phase is not active.
    // activeWorktrees: their worktree paths, so no sweep (startup / daily / manual) removes temp dirs registered there.
    getActivity: () => {
      const ids = new Set([
        ...activeBuilds.keys(), ...activeReviews.keys(), ...activeGates.keys(), ...preparingRuns.keys(),
        ...reservingBuilds, ...reservingReviews.keys(),
      ])
      const worktrees = []
      for (const id of ids) {
        const wt = db.getTodo(id)?.worktreePath
        if (wt) worktrees.push(wt)
      }
      for (const r of db.listTodoRunStates({ phases: ['queued', 'building', 'reviewing', 'merging'] })) {
        ids.add(r.id)
        if (r.worktreePath) worktrees.push(r.worktreePath)
      }
      return { preparing: preparingRuns.size > 0 || reservingBuilds.size > 0, activeTodoIds: ids, activeWorktrees: worktrees }
    },
  })
  const HYGIENE_STARTUP_MIN_GAP_MS = 60 * 60 * 1000
  let hygieneStartupTimer = null
  function scheduleStartupHygiene() {
    const delay = Number(hygiene?.startupDelayMs)
    if (!Number.isFinite(delay) || delay < 0 || shuttingDown) return
    hygieneStartupTimer = setTimeout(() => {
      hygieneStartupTimer = null
      if (shuttingDown) return
      // A restart loop must not turn into a sweep loop.
      const lastAt = Number(db.getKv('hygiene.last', null)?.at || 0)
      if (lastAt && clock() - lastAt < HYGIENE_STARTUP_MIN_GAP_MS) return
      void hygieneService.sweep({ reason: 'startup' })
        .catch(err => log?.warn?.('[core] startup hygiene failed', { error: String(err?.message || err) }))
    }, delay)
    hygieneStartupTimer.unref?.()
  }

  function runTopicAutoArchive({ now = clock(), dryRun = false, force = false } = {}) {
    const s = db.getSettings()
    const days = s.topicAutoArchiveDays
    if (!s.topicAutoArchive && !force) return { enabled: false, days, dryRun, candidates: 0, archived: [] }
    const candidates = db.selectTopicAutoArchiveCandidates({ days, now })
    const archived = []
    for (const c of candidates) {
      if (activeTopicRuns.has(c.id)) continue // a turn started after the SQL read: leave it alone
      if (!dryRun) {
        db.setTopicArchived(c.id, true, {
          actor: 'auto',
          reason: `闲置超过 ${days} 天且无未完成任务卡，已自动归档`,
          detail: { days, lastMessageAt: c.lastMessageAt, restoredAt: c.restoredAt },
          now,
        })
      }
      archived.push({ id: c.id, title: c.title, lastMessageAt: c.lastMessageAt })
    }
    if (!dryRun && archived.length) {
      log?.info?.(`[core] topic auto-archive: ${archived.length} topic(s) idle > ${days}d archived`)
      emit('core.topic.auto_archived', { topicIds: archived.map(a => a.id), days, at: now })
    }
    return { enabled: Boolean(s.topicAutoArchive), days, dryRun, candidates: candidates.length, archived }
  }

  async function tickMaintenance(now = clock()) {
    if (shuttingDown || maintenanceInFlight) return { ran: false }
    const last = db.getKv(MAINTENANCE_KV, null)
    const lastAt = Number(last?.at || 0)
    if (lastAt && now >= lastAt && now - lastAt < MAINTENANCE_EVERY_MS) return { ran: false, lastAt }
    maintenanceInFlight = true
    try {
      const started = Date.now()
      try {
        syncWorkJournal()
      } catch (err) {
        log?.warn?.('[core] work_journal retry failed', { error: String(err?.message || err) })
      }
      let topicArchive
      try {
        topicArchive = runTopicAutoArchive({ now })
      } catch (err) {
        topicArchive = { error: String(err?.message || err) }
      }
      // The settings page has always promised a daily run of the retention cleanup (done cards past retentionDays →
      // archived, expired wake_log / memory tokens, unreferenced expired attachments); it rides the same tick.
      let retention
      try {
        retention = db.runRetentionCleanup({ now })
      } catch (err) {
        retention = { error: String(err?.message || err) }
      }
      // Kernel JSONL logs only ever grow (≈7 MB/day of ACP frames in production): rotate by size, one generation kept.
      // #150: the rotation is the first step of the hygiene sweep (+ hard cap, backups, orphan worktrees, temp dirs).
      let swept
      try {
        swept = compactHygieneReport(await hygieneService.sweep({ reason: 'daily', now }))
      } catch (err) {
        swept = { error: String(err?.message || err) }
      }
      // #150: another sweep (manual / startup) was still running, so the daily one did not happen. Recording the day as
      // done would throttle it for 24 h: leave the record alone, the next poll runs maintenance again.
      if (swept?.reason === 'in-flight') return { ran: false, reason: 'hygiene-in-flight', at: now }
      // #142: lightweight read-only memory governance stats (never mutates memories or wakes the lead).
      let memoryGovernance
      try {
        memoryGovernance = db.memoryGovernanceStats({ now })
      } catch (err) {
        memoryGovernance = { error: String(err?.message || err).slice(0, 200) }
      }
      const report = {
        at: now,
        ms: Date.now() - started,
        topicArchive: { ...topicArchive, archived: (topicArchive.archived || []).length },
        retention,
        logs: swept?.logs || { skipped: swept?.reason || swept?.error || 'not-run' },
        hygiene: swept?.ran
          ? { reason: swept.reason, dryRun: swept.dryRun, totals: swept.totals, ms: swept.ms }
          : { error: swept?.error || swept?.reason || 'not-run' },
        memoryGovernance,
      }
      db.setKv(MAINTENANCE_KV, report)
      return { ran: true, ...report }
    } finally {
      maintenanceInFlight = false
    }
  }

  // #59 load view for diagnostics: process memory / handles and the size of every long-lived in-memory table.
  function runtimeLoad() {
    const mem = process.memoryUsage()
    const resources = {}
    for (const r of process.getActiveResourcesInfo?.() || []) resources[r] = (resources[r] || 0) + 1
    return {
      at: Date.now(),
      uptimeSec: Math.round(process.uptime()),
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      externalBytes: mem.external,
      activeResources: resources,
      maps: {
        activeTopicRuns: activeTopicRuns.size,
        activeBuilds: activeBuilds.size,
        activeReviews: activeReviews.size,
        inFlightMerges: inFlightMerges.size,
        stallWatch: stallWatch.size,
        settlingRuns: settlingRuns.size,
        parkedRuns: parkedRuns.size,
        settledRuns: settledRuns.size,
        pendingReopens: pendingReopens.size,
        restartResumes: restartResumes.size,
        detachedRows: detachedRows.size,
        compactingSessions: compactingSessions.size,
        lastQuotaProbeAt: lastQuotaProbeAt.size,
      },
      maintenance: db.getKv(MAINTENANCE_KV, null),
    }
  }

  if (Number(schedulePollMs) > 0) {
    scheduleTimer = setInterval(() => {
      void tickSchedules().catch(err => log?.warn?.('[core] tickSchedules failed', { error: String(err?.message || err) }))
      void tickMaintenance().catch(err => log?.warn?.('[core] tickMaintenance failed', { error: String(err?.message || err) }))
      void tickWatchdog().catch(err => log?.warn?.('[core] tickWatchdog failed', { error: String(err?.message || err) }))
      void tickQuotaGate().catch(err => log?.warn?.('[core] tickQuotaGate failed', { error: String(err?.message || err) }))
      void tickAutonomy().catch(err => log?.warn?.('[core] tickAutonomy failed', { error: String(err?.message || err) }))
    }, Math.max(1000, Number(schedulePollMs)))
    scheduleTimer.unref?.()
  } else if (Number(watchdogPollMs) > 0) {
    watchdogTimer = setInterval(() => {
      void tickWatchdog().catch(err => log?.warn?.('[core] tickWatchdog failed', { error: String(err?.message || err) }))
      void tickQuotaGate().catch(err => log?.warn?.('[core] tickQuotaGate failed', { error: String(err?.message || err) }))
      void tickAutonomy().catch(err => log?.warn?.('[core] tickAutonomy failed', { error: String(err?.message || err) }))
    }, Math.max(1000, Number(watchdogPollMs)))
    watchdogTimer.unref?.()
  }

  async function collectTeamSkills(projectId = '') {
    const projects = projectId
      ? [db.getProject(projectId)].filter(Boolean)
      : db.listProjects()
    const out = []
    for (const p of projects) {
      if (!p?.repoPath) continue
      const branch = p.defaultBranch || 'main'
      const res = await listTeamSkills(p.repoPath, branch)
      out.push({
        projectId: p.id,
        projectName: p.displayName || p.name,
        branch,
        tipSha: res.tipSha || '',
        cached: Boolean(res.cached),
        skills: res.skills,
        error: res.error,
      })
    }
    return out
  }

  // ---- Config / Project / Diagnostics helpers ----
  async function getSystemConfig() {
    const settings = db.getSettings()
    const chief = db.getAgent(settings.chiefAgentId) || pickAgentByRole('', 'chief')
    const teamSkills = await collectTeamSkills()
    return {
      brand: BRAND_NAME,
      version: VERSION,
      mcpServerName: MCP_SERVER_NAME,
      dbPath: db.dbPath,
      settings,
      chief,
      harnesses: listAvailableHarnesses(),
      teamSkills,
    }
  }

  async function configureChief(args = {}, { caller = 'user' } = {}) {
    const effectiveCaller = (caller === 'chief' || args?.caller === 'chief') ? 'chief' : 'user'
    const settings = db.getSettings()
    if (args.charter !== undefined && String(args.charter ?? '') !== settings.charter) {
      assertMaxLength('charter', String(args.charter ?? ''), MAX_CHARTER_CHARS)
    }
    const rawCloneRoot = args.default_clone_root ?? args.defaultCloneRoot
    if (rawCloneRoot !== undefined) {
      assertMaxLength('defaultCloneRoot', String(rawCloneRoot || '').trim(), MAX_CLONE_ROOT_CHARS)
    }
    const chiefId = String(args.chief_agent_id || args.chiefAgentId || settings.chiefAgentId || 'agent-chief')
    const curChief = db.getAgent(chiefId) || pickAgentByRole('', 'chief')
    const updatedChief = db.saveAgent({
      id: curChief?.id || chiefId,
      name: curChief?.name || '总管',
      role: 'chief',
      harness: args.harness ?? curChief?.harness,
      authMode: args.auth_mode ?? args.authMode ?? curChief?.authMode,
      profile: args.profile ?? curChief?.profile,
      provider: args.provider ?? curChief?.provider,
      model: args.model ?? curChief?.model,
      effort: args.effort ?? args.reasoningEffort ?? curChief?.effort,
      sandbox: args.sandbox ?? args.sandboxMode ?? curChief?.sandbox,
      baseUrl: args.base_url ?? args.baseUrl ?? curChief?.baseUrl,
      customModel: args.custom_model ?? args.customModel ?? curChief?.customModel,
      systemPrompt: args.system_prompt ?? args.systemPrompt ?? curChief?.systemPrompt,
      modelConfigs: args.model_configs ?? args.modelConfigs,
      autoFallback: args.auto_fallback ?? args.autoFallback ?? curChief?.autoFallback,
      modelCooldownMinutes: args.model_cooldown_minutes ?? args.modelCooldownMinutes ?? curChief?.modelCooldownMinutes,
      quotaCooldownMinutes: args.quota_cooldown_minutes ?? args.quotaCooldownMinutes ?? curChief?.quotaCooldownMinutes,
      isBuiltin: curChief?.isBuiltin ?? true,
    })
    const allowSafetyValveChanges = effectiveCaller !== 'chief'
    const updatedSettings = db.updateSettings({
      chiefAgentId: updatedChief.id,
      ...(args.memory_enabled !== undefined || args.memoryEnabled !== undefined ? { memoryEnabled: args.memory_enabled ?? args.memoryEnabled } : {}),
      ...(args.charter !== undefined ? { charter: args.charter } : {}),
      ...(args.max_concurrent_builds !== undefined || args.maxConcurrentBuilds !== undefined ? { maxConcurrentBuilds: args.max_concurrent_builds ?? args.maxConcurrentBuilds } : {}),
      ...(args.default_clone_root !== undefined || args.defaultCloneRoot !== undefined ? { defaultCloneRoot: args.default_clone_root ?? args.defaultCloneRoot } : {}),
      ...(allowSafetyValveChanges && (args.confirm_unreviewed_merge !== undefined || args.confirmUnreviewedMerge !== undefined)
        ? { confirmUnreviewedMerge: args.confirm_unreviewed_merge ?? args.confirmUnreviewedMerge }
        : {}),
      ...(allowSafetyValveChanges && (args.build_stall_watchdog !== undefined || args.buildStallWatchdog !== undefined)
        ? { buildStallWatchdog: args.build_stall_watchdog ?? args.buildStallWatchdog }
        : {}),
      ...(allowSafetyValveChanges && (args.build_stall_warn_ms !== undefined || args.buildStallWarnMs !== undefined)
        ? { buildStallWarnMs: args.build_stall_warn_ms ?? args.buildStallWarnMs }
        : {}),
      ...(allowSafetyValveChanges && (args.build_stall_heal_ms !== undefined || args.buildStallHealMs !== undefined)
        ? { buildStallHealMs: args.build_stall_heal_ms ?? args.buildStallHealMs }
        : {}),
      ...(allowSafetyValveChanges && (args.build_stall_cooldown_ms !== undefined || args.buildStallCooldownMs !== undefined)
        ? { buildStallCooldownMs: args.build_stall_cooldown_ms ?? args.buildStallCooldownMs }
        : {}),
      ...(args.harness ? { defaultHarness: args.harness } : {}),
    })
    return { settings: updatedSettings, chief: updatedChief }
  }

  async function inspectProjectRepo({ projectId, repoPath = '' }) {
    const project = projectId ? db.getProject(projectId) : null
    const target = repoPath || project?.repoPath
    if (!target) throw new Error('项目未配置 repoPath')
    return inspectProjectRepoReadOnly(target)
  }

  // #60: one entry point for all four new-project paths. mode:
  //   clone     — clone githubRepo (picked from the gh list or typed) under cloneParentDir / defaultCloneRoot /
  //               <dataDir>/repos; an existing clone of the same repo at the target is bound instead of failing
  //   local     — bind an existing Git repository at repoPath (githubRepo optional, read from origin)
  //   workspace — plain folder at repoPath (or <workspaceParentDir|dataDir/workspaces>/<name>), created if
  //               missing, never git-initialised; the project gets mode='workspace'
  // Name / display name / default branch / test command are derived when left empty; detectTestCommand=false
  // keeps an empty test command empty.
  async function importGithubProject({
    githubRepo = '',
    mode = 'local',
    repoPath = '',
    cloneParentDir = '',
    workspaceParentDir = '',
    name = '',
    displayName = '',
    defaultBranch = '',
    testCommand = '',
    testTimeoutSec,
    detectTestCommand: autoDetectTest = true,
    description = '',
    accent = '',
    ownerAgentId = '',
    reviewerAgentId = '',
    autoDispatch,
    autoAnswerRoutine,
    autoMergeAfterReview,
    requireHumanForDeploy,
    requireUiConfirm,
  } = {}) {
    const importMode = String(mode || 'local').trim().toLowerCase()
    if (!['local', 'clone', 'workspace'].includes(importMode)) {
      throw makeRpcError(`无效的导入方式：${mode}（只能是 local / clone / workspace）`, ERROR_CODES.RPC_BAD_INPUT, 400)
    }
    const parsed = String(githubRepo || '').trim() ? parseGithubRepoInput(githubRepo) : null
    if (String(githubRepo || '').trim() && !parsed) throw new Error(`无效的 GitHub 仓库：${githubRepo}`)
    if (importMode === 'clone' && !parsed) throw new Error('clone 方式需要提供 GitHub 仓库（owner/repo 或 URL）')
    const assertNotStudio = p => {
      if (isInsideStudioPlugins(p)) throw new Error(`拒绝把项目目录放在 Studio 插件目录内：${p}`)
    }
    const assertUnusedPath = p => {
      const target = resolve(p)
      const dup = db.listProjects().find(x => x.repoPath && resolve(x.repoPath) === target)
      if (dup) throw new Error(`该目录已是项目「${dup.displayName || dup.name}」，无需重复导入：${target}`)
    }
    const extras = {
      description,
      ...(accent ? { accent } : {}),
      ...(testTimeoutSec !== undefined ? { testTimeoutSec } : {}),
      ownerAgentId,
      reviewerAgentId,
      ...(autoDispatch !== undefined ? { autoDispatch } : {}),
      ...(autoAnswerRoutine !== undefined ? { autoAnswerRoutine } : {}),
      ...(autoMergeAfterReview !== undefined ? { autoMergeAfterReview } : {}),
      ...(requireHumanForDeploy !== undefined ? { requireHumanForDeploy } : {}),
      ...(requireUiConfirm !== undefined ? { requireUiConfirm } : {}),
    }
    const pickTest = dir => String(testCommand || '').trim() || (autoDetectTest === false ? '' : detectTestCommand(dir))

    if (importMode === 'workspace') {
      const folderName = safeFolderName(name || displayName)
      let dir = String(repoPath || '').trim()
      if (!dir) {
        if (!folderName) throw new Error('workspace 需要提供目录或项目名称')
        dir = join(workspaceParentDir || join(dataDir, 'workspaces'), folderName)
      }
      dir = resolve(dir)
      assertNotStudio(dir)
      assertUnusedPath(dir)
      const { created } = ensureWorkspaceDir(dir)
      const base = dir.split(/[\\/]/).filter(Boolean).pop() || 'workspace'
      const projName = String(name || '').trim() || base
      const project = db.createProject({
        ...extras,
        name: projName,
        displayName: String(displayName || '').trim() || projName,
        repoPath: dir,
        githubRepo: parsed?.slug || '',
        remoteUrl: '',
        defaultBranch: 'main',
        testCommand: pickTest(dir),
        mode: 'workspace',
      })
      return { project, repo: { exists: true, isGitRepo: false, repoPath: dir, created }, mode: 'workspace' }
    }

    let resolvedPath = String(repoPath || '').trim()
    let inspected = null
    let bound = false
    if (importMode === 'clone') {
      const parent = cloneParentDir || db.getSettings().defaultCloneRoot || join(dataDir, 'repos')
      resolvedPath = resolve(join(parent, parsed.repo))
      assertNotStudio(resolvedPath)
      assertUnusedPath(resolvedPath)
      if (existsSync(resolvedPath)) {
        const existing = await inspectRepo(resolvedPath)
        if (existing.isGitRepo && String(existing.githubRepo || '').toLowerCase() === parsed.slug.toLowerCase()) {
          inspected = existing
          bound = true
        } else {
          throw new Error(`目标目录已存在且不是 ${parsed.slug} 的克隆：${resolvedPath}（换一个克隆父目录，或用「本地仓库」绑定）`)
        }
      } else {
        inspected = await cloneGithubRepo({ githubRepo: parsed.slug, targetDir: resolvedPath, branch: defaultBranch })
      }
    } else {
      if (!resolvedPath) throw new Error('local 模式需要提供 repoPath')
      inspected = await inspectRepo(resolvedPath)
      if (!inspected.isGitRepo) throw new Error(`指定路径不是 Git 仓库: ${resolvedPath}（纯文件夹请用「文件夹 workspace」）`)
      assertNotStudio(inspected.repoPath)
      assertUnusedPath(inspected.repoPath)
    }
    const slug = parsed?.slug || inspected.githubRepo || ''
    const root = inspected.repoPath || resolvedPath
    const base = String(name || '').trim() || parsed?.repo || root.split(/[\\/]/).filter(Boolean).pop() || 'project'
    const project = db.createProject({
      ...extras,
      name: base,
      displayName: String(displayName || '').trim() || base,
      repoPath: root,
      githubRepo: slug,
      remoteUrl: inspected.remoteUrl || parsed?.cloneUrl || '',
      defaultBranch: defaultBranch || inspected.defaultBranch || 'main',
      testCommand: pickTest(root),
      mode: 'repo',
    })
    return { project, repo: inspected, mode: importMode, ...(bound ? { bound: true } : {}) }
  }

  // ---- #59 get-state: paged view by default, legacy full snapshot on { full: true } ----
  // Page view (what the workbench asks for): topics = one keyset page (pinned, updated_at, id) of live topics, the
  // active topic carries its 40-message window, every other topic only its newest message (enough for the reply
  // notifications); topics referenced by returned cards but outside the page come along as `outOfPage` rows without
  // messages. Todos = every live card (not done/closed: the working set the board, counts and notifications run on)
  // + a keyset page of done/closed cards (optionally one project) + done/closed cards of any project touched in the
  // last 24 h. Counts for what is not sent are in `todoCounts` / `page`. { full: true } = the pre-#59 snapshot (all
  // topics with windows, all cards) for export / search; both still pass fitSnapshotBudget.
  // The view comes from the call's input or, for RPCs that return `state`, from the HTTP envelope (rpcView).
  const STATE_TOPIC_PAGE = 100
  const STATE_TODO_PAGE = 200
  let lastStateStamp = 0 // #188: updatedAt never repeats
  const LIVE_TODO_CAP = 2000
  const RECENT_TERMINAL_MS = 24 * 60 * 60 * 1000
  const LIVE_PHASES = Object.freeze(TODO_PHASES.filter(p => !isTerminalPhase(p)))
  const TERMINAL_PHASES = Object.freeze(TODO_PHASES.filter(p => isTerminalPhase(p)))

  function stateTodoView(t, { warnPercent, modelWindows, projectById }) {
    const diag = t.phase === 'failed' ? resolveTodoLastErrorDiagnosis(t) : null
    return todoCardStub({
      ...t,
      modelState: enrichModelStateWithContext(t.modelState, { warnPercent, modelWindows }),
      reviewModelState: enrichModelStateWithContext(t.reviewModelState, { warnPercent, modelWindows }),
      ...(diag?.remedy ? { lastErrorRemedy: diag.remedy, ...(diag.code ? { lastErrorCode: diag.code } : {}) } : {}),
      gateOwner: gateOwnerFor(t, projectById.get(t.projectId)),
      stall: stallView(t.id),
      liveActivity: liveActivityView(t.id),
    })
  }

  function getStateSnapshot(input = {}) {
    const view = { ...(rpcView.getStore() || {}), ...(input && typeof input === 'object' ? input : {}) }
    const settings = db.getSettings()
    const warnPercent = settings.contextWarnPercent
    const modelWindows = collectKnownModelWindows()
    const projectsList = db.listProjects()
    const projectById = new Map(projectsList.map(p => [p.id, p]))
    const ctx = { warnPercent, modelWindows, projectById }
    const queueOf = queue => ({ queueCount: queue.length, queue: queue.slice(0, MAX_QUEUED_ITEMS_IN_VIEW) })
    const queueView = topicId => queueOf(db.listTopicQueue(topicId))
    const executorState = id => {
      const active = activeTopicRuns.get(id)
      return active?.executor ? { executorRun: { ...active.executor, sessionId: active.sessionId, runId: active.runId } } : {}
    }
    // #130: present only while one of the topic's sessions holds an unconfirmed stop.
    const stopState = t => {
      const stopUnconfirmed = topicStopView(t)
      return stopUnconfirmed ? { stopUnconfirmed } : {}
    }
    const withWindow = (t, limit) => {
      const { messages, total } = db.listTopicMessages(t.id, { limit })
      return {
        ...t,
        modelState: enrichModelStateWithContext(t.modelState, { warnPercent, modelWindows }),
        messages,
        messagesOmitted: Math.max(0, total - messages.length),
        messagesWindow: 'full',
        ...queueView(t.id), ...executorState(t.id), ...stopState(t),
      }
    }
    const full = view.full === true
    let topics
    let todos
    let page
    if (full) {
      const includeArchived = Boolean(view.includeArchived)
      topics = db.listTopics({ includeArchived }).map(t => withWindow(t, MAX_TOPIC_MESSAGES_IN_VIEW))
      todos = db.listTodos({ includeArchived }).map(t => stateTodoView(t, ctx))
      page = { mode: 'full' }
    } else {
      const now = clock()
      const projectId = String(view.projectId || '')
      const phase = TODO_PHASES.includes(String(view.phase || '')) ? String(view.phase) : ''
      const todoLimit = Math.max(1, Math.min(2000, Math.floor(Number(view.todoLimit)) || STATE_TODO_PAGE))
      const seen = new Set()
      const rows = []
      const push = list => { for (const t of list) if (!seen.has(t.id)) { seen.add(t.id); rows.push(t) } }
      let livePage = { hasMore: false }
      let termPage
      if (phase) {
        termPage = db.listTodosPage({ projectId, phases: [phase], limit: todoLimit, cursor: view.todoCursor || '', projection: 'card' })
        push(termPage.todos)
      } else {
        livePage = db.listTodosPage({ phases: LIVE_PHASES, limit: LIVE_TODO_CAP, projection: 'card' })
        push(livePage.todos)
        termPage = db.listTodosPage({ projectId, phases: TERMINAL_PHASES, limit: todoLimit, cursor: view.todoCursor || '', projection: 'card' })
        push(termPage.todos)
        if (projectId) {
          push(db.listTodosPage({ phases: TERMINAL_PHASES, limit: 100, projection: 'card' }).todos.filter(t => now - Number(t.updatedAt || 0) <= RECENT_TERMINAL_MS))
        }
      }
      todos = rows.map(t => stateTodoView(t, ctx))

      const topicLimit = Math.max(1, Math.min(1000, Math.floor(Number(view.topicLimit)) || STATE_TOPIC_PAGE))
      const includeArchivedTopics = Boolean(view.includeArchivedTopics ?? view.includeArchived)
      // Live topics are one page; 「显示已归档」 adds a separate page of archived topics (an archived topic keeps its
      // old updated_at, so mixing both in one ordering would push it out of the first page).
      const tp = db.listTopicsPage({ limit: topicLimit, cursor: view.topicCursor || '' })
      const ap = includeArchivedTopics ? db.listTopicsPage({ limit: topicLimit, archivedOnly: true }) : { topics: [], hasMore: false }
      const activeTopicId = String(view.activeTopicId || '') || tp.topics[0]?.id || ''
      const inPage = new Set([...tp.topics, ...ap.topics].map(t => t.id))
      const extraIds = [activeTopicId, ...rows.map(t => t.topicId)].filter(id => id && !inPage.has(id))
      // Referenced-only topics follow the archive filter (a card's badge reads a missing and an archived topic alike);
      // the active topic always comes along so an archived topic opened from search still renders.
      const extra = db.getTopicsByIds(extraIds).filter(t => includeArchivedTopics || !t.archived || t.id === activeTopicId)
      // #185: newest message, message count and queue of every non-active topic of the page in three statements
      // (was three per topic on every refresh).
      const tails = db.listTopicTails(tp.topics.filter(t => t.id !== activeTopicId).map(t => t.id))
      const tail = t => {
        const { last, total, queue } = tails.get(t.id)
        return {
          ...t,
          modelState: enrichModelStateWithContext(t.modelState, { warnPercent, modelWindows }),
          messages: last ? [last] : [],
          messagesOmitted: Math.max(0, total - (last ? 1 : 0)),
          messagesWindow: 'tail',
          ...queueOf(queue), ...executorState(t.id), ...stopState(t),
        }
      }
      const slim = t => ({
        id: t.id, number: t.number, lastError: t.lastError,
        title: t.title, projectId: t.projectId, archived: t.archived, archivedAt: t.archivedAt, archivedBy: t.archivedBy,
        pinned: t.pinned, running: t.running, autopilot: t.autopilot, lastMessageAt: t.lastMessageAt, createdAt: t.createdAt,
        updatedAt: t.updatedAt, messages: [], messagesOmitted: 0, messagesWindow: 'none', queue: [],
      })
      topics = [
        ...tp.topics.map(t => (t.id === activeTopicId ? withWindow(t, MAX_TOPIC_MESSAGES_IN_VIEW) : tail(t))),
        ...ap.topics.map(t => (t.id === activeTopicId ? withWindow(t, MAX_TOPIC_MESSAGES_IN_VIEW) : slim(t))),
        // Referenced-only rows are just what a card badge / lookup needs (no brief, messages or queue).
        ...extra.map(t => (t.id === activeTopicId
          ? { ...withWindow(t, MAX_TOPIC_MESSAGES_IN_VIEW), outOfPage: true }
          : { ...slim(t), outOfPage: true })),
      ]
      const counts = db.countTopics()
      page = {
        mode: 'page',
        topics: {
          limit: topicLimit, returned: tp.topics.length, hasMore: tp.hasMore, nextCursor: tp.nextCursor,
          archivedReturned: ap.topics.length, archivedHasMore: ap.hasMore,
          live: counts.live, archived: counts.archived, byProject: counts.byProject, includeArchived: includeArchivedTopics, activeTopicId,
        },
        todos: {
          limit: todoLimit, projectId, phase, returned: todos.length, hasMore: termPage.hasMore, nextCursor: termPage.nextCursor,
          liveTruncated: Boolean(livePage.hasMore),
        },
      }
    }
    const snapshot = {
      brand: BRAND_NAME,
      version: VERSION,
      settings,
      modelWindows,
      projects: projectsList,
      agents: db.listAgents(),
      topics,
      todos,
      todoCounts: db.todoCounts(),
      page,
      todoQueue: db.listTodoQueue(),
      watches: db.listTodoWatches(),
      schedules: db.listSchedules(),
      quotaProviders: db.listQuotaProviders().map(sanitizeQuotaProviderForUi),
      harnesses: listAvailableHarnesses(),
      activeBuilds: [...activeBuilds.keys()],
      activeReviews: [...activeReviews.keys()],
      // #130: maintenance sessions (memory tidy-up, harness probes) whose engine turn is unconfirmed; [] when none.
      maintenanceStopUnconfirmed: maintenanceStopView(),
      // #75: live quota pauses (one per paused agent): reason, agent, pausedAt, untilMs (ETA), queuedCount.
      quotaPauses: quotaGateSnapshot(),
      // #188: strictly increasing within this kernel, so "built later" is decidable between any two answers.
      updatedAt: (lastStateStamp = Math.max(Date.now(), lastStateStamp + 1)),
    }
    // #188 delta: the web client names the digests of the rows and sections it holds (input.delta.known, never the
    // view of the HTTP envelope) and gets this very answer without them. What is compared is the snapshot after its
    // budget cut, so the client's merge equals the full answer also when that one is trimmed. A request that is not
    // well formed gets the full answer.
    const known = readStateDeltaRequest(input?.delta)
    if (!known) return fitSnapshotBudget(snapshot)
    // Within the budget (the usual case) the snapshot is its own fit: only the small answer is copied.
    const fitted = byteLen(snapshot) <= SNAPSHOT_BUDGET ? snapshot : fitSnapshotBudget(snapshot)
    const delta = buildStateDelta(fitted, known)
    return delta ? structuredClone(delta) : fitSnapshotBudget(snapshot)
  }

  async function getDiagnostics() {
    const doctor = typeof doctorFn === 'function' ? await doctorFn() : null
    const teamSkills = await collectTeamSkills()
    const wd = currentWatchdogConfig()
    return {
      brand: BRAND_NAME,
      version: VERSION,
      mcpServerName: MCP_SERVER_NAME,
      dbPath: db.dbPath,
      tables: db.listTables(),
      harnesses: listAvailableHarnesses(),
      activeTopicRuns: activeTopicRuns.size,
      activeBuilds: activeBuilds.size,
      activeReviews: activeReviews.size,
      mcpToolsCount: tools.size,
      bridgePort: bridge?.port || null,
      doctor,
      recentWakes: db.listWakeLog(20),
      // #73: per-reply length of recent Chief replies against the configured ceiling (soft limit, never truncated).
      chiefReplies: db.chiefReplyStats({ limit: 50, replyLimit: db.getSettings()?.chiefReplyMaxChars }),
      // #48: async failures the kernel survived (dropped rejections, failed event handlers); null = not wired.
      runtimeFaults: typeof faults?.snapshot === 'function' ? faults.snapshot() : null,
      teamSkills,
      watchdog: {
        ...wd,
        watchedCount: stallWatch.size,
        lastAutoHealAt,
      },
      quotaGate: quotaGateDiagnostics(),
      // #52/#63: counts from this process's one-time boot reconciliation (null before it ran).
      startupRecovery: summarizeStartupRecovery(bootRecoveryReport),
      // #254 + #256 (OPT-5): dual-DB topic & task-card settlement outbox sync & conflict diagnostics.
      settlementOutbox: (() => {
        const allPending = typeof runtime?.listPendingOutbox === 'function' ? runtime.listPendingOutbox() : []
        return {
          pending: allPending.length,
          pendingTopics: allPending.filter(e => e.topicId).length,
          pendingTodos: allPending.filter(e => e.todoId && !e.topicId).length,
          conflicts: [...outboxConflicts.values()],
        }
      })(),
      // #64: autonomy loops — master switch, each loop's switch, limits (remaining per card), last run and result.
      autonomy: autonomyDiagnostics(),
      // #59: process load + in-memory table sizes, and the storage capacity view (rows / bytes per table).
      load: runtimeLoad(),
      storage: db.storageStats({ logDir }),
    }
  }

  // #75: pause state + history for the diagnostics page.
  function quotaGateDiagnostics() {
    const settings = db.getSettings()
    const active = quotaGateSnapshot()
    const history = db.listQuotaPauseHistory(20).map(p => ({ ...p, agentName: db.getAgent(p.agentId)?.name || p.agentId }))
    const lastResume = history.find(p => p.resumedAt > 0) || null
    const blocked = db.listTodos({ includeArchived: false }).filter(t => t.quotaBlockedAt > 0)
      .map(t => ({ id: t.id, number: t.number, title: t.title, quotaFailCount: t.quotaFailCount, quotaBlockedAt: t.quotaBlockedAt }))
    return {
      paused: active.length > 0,
      active,
      queuedCount: active.reduce((n, p) => n + p.queuedCount, 0),
      lastResume: lastResume ? { agentId: lastResume.agentId, agentName: lastResume.agentName, at: lastResume.resumedAt, by: lastResume.resumedBy, note: lastResume.resumeNote } : null,
      history,
      blockedTodos: blocked,
      settings: {
        quotaFailLimit: settings.quotaFailLimit,
        quotaAutoResume: settings.quotaAutoResume,
        quotaProbeIntervalMs: settings.quotaProbeIntervalMs,
      },
    }
  }

  async function getModelCatalog(input = {}, manual = false) {
    const harnessFilter = String(input?.harness || input?.id || '').trim()
    const filterBase = stripAcpSuffix(harnessFilter)
    if (input?.refresh === true && adapters) {
      const options = { force: manual, revalidate: true } // Automatic effort lookups can bypass the cache only.
      if (harnessFilter) await discovery.refreshOne(harnessFilter, options)
      else await discovery.refreshAll(options)
      if (manual) {
        const refreshedManifests = typeof registry?.list === 'function' ? registry.list() : []
        for (const m of refreshedManifests) {
          const eng = m._meta?.['infinite-code']?.engine || stripAcpSuffix(m.id)
          if (harnessFilter && m.id !== harnessFilter && eng !== harnessFilter && eng !== filterBase) continue
          const entry = discovery.getEntry(m.id)
          if (entry?.stage === 'discovery' && entry.models?.length > 0) markAdapterCatalogSuperseded(m.id)
        }
      }
      if (!harnessFilter || harnessFilter === 'dsh-acp' || harnessFilter === 'dsh' || filterBase === 'dsh') {
        await syncDshAdapterCatalog(discovery.getEntry('dsh-acp'))
      }
    }
    const manifests = typeof registry?.list === 'function' ? registry.list() : []
    const runtimeModels = []
    if (manifests.length) {
      for (const m of manifests) {
        const engine = m._meta?.['infinite-code']?.engine || stripAcpSuffix(m.id)
        const adp = adapterForEngine(engine)
        if (!adp?.onHermesCatalog && !isAdapterCatalogSuperseded(m.id, adp) && Array.isArray(adp?.models) && adp.models.length) {
          discovery.recordExternalModels(m.id, engine, adp.models)
          if (!harnessFilter || m.id === harnessFilter || engine === harnessFilter || engine === filterBase) {
            for (const raw of adp.models) {
              const norm = normalizeDiscoveredModel(raw, { harness: m.id, engine })
              if (norm) runtimeModels.push(norm)
            }
          }
        }
      }
    } else {
      const adapterList = adapters instanceof Map
        ? [...adapters.values()]
        : (adapters && typeof adapters === 'object' ? Object.values(adapters) : [])
      for (const a of adapterList) {
        const engine = String(a?.id || '')
        if (!Array.isArray(a?.models)) continue
        for (const raw of a.models) {
          const norm = normalizeDiscoveredModel(raw, { harness: engine, engine: stripAcpSuffix(engine) })
          if (norm && (!harnessFilter || norm.harness === harnessFilter || norm.engine === harnessFilter || norm.engine === filterBase)) {
            runtimeModels.push(norm)
          }
        }
      }
    }
    const harnesses = listAvailableHarnesses()
    const modelWindows = { ...collectKnownModelWindows() }
    const merged = dedupeModels([...discovery.getCachedModels({ harness: harnessFilter }), ...runtimeModels], { preferFirstEfforts: true })
    const models = merged.map(m => {
      const ownCtx = parseContextWindow(m.contextWindow)
      if (ownCtx !== undefined && ownCtx !== null) {
        if (!modelWindows[m.id]) modelWindows[m.id] = ownCtx
        return m
      }
      const cached = resolveModelContextWindow(modelWindows, m.id)
      return cached !== undefined ? { ...m, contextWindow: cached } : m
    })
    return { harnesses, models, modelWindows }
  }

  // #58: measure one harness for real: initialize → can it take the kernel's HTTP MCP (capability check, nothing
  // contacted) → open a session with no MCP servers → one short prompt (auth is often only checked on the first turn,
  // e.g. dsh) bounded by the 120 s handle → drop the session. The result is the adapter's own health record, so
  // get-state reports the same state afterwards. get-state itself never spawns an engine.
  async function probeHarness({ id = '' } = {}) {
    const manifest = registry?.get?.(String(id)) || registry?.byEngine?.(String(id)) || null
    if (!manifest) throw Object.assign(new Error(`未注册的 harness: ${String(id)}`), { status: 404 })
    const engine = manifest._meta?.['infinite-code']?.engine || stripAcpSuffix(manifest.id)
    if (harnessUpdater.isUpdating(manifest.id) || harnessUpdater.isUpdating(engine)) {
      throw Object.assign(new Error(`引擎 ${manifest.name || manifest.id} 正在更新中，请等待更新完成后再检测`), { status: 409, code: 'HARNESS_UPDATE_IN_PROGRESS' })
    }
    const adapter = adapterForEngine(engine)
    const pre = harnessStatus({ manifest, adapter, noEngine: !adapters })
    if (!adapter || (pre.state === 'not-installed' && !pre.canProbePackage)) return { id: manifest.id, status: pre, harnesses: listAvailableHarnesses() }
    // #130: on a Hermes gateway the probe turn is a maintenance turn like a tidy-up (adapter-only session, its record
    // kept in the core): while the previous probe's turn is unconfirmed, no new probe session or prompt.
    const maintenanceKind = `probe:${manifest.id}`
    const gatewayProbe = Boolean(adapter.gateway)
    if (gatewayProbe) {
      // #130 round 9: a probe of this kind on its way to its prompt (session opening, record written, prompt not yet
      // in flight) shows nowhere else; a second probe would take its record and send a second prompt.
      const starting = probesStarting.get(maintenanceKind)
      if (starting) throw Object.assign(new Error(`另一次连接检测正在进行（会话 ${starting}），请等它结束后再检测`), { status: 409 })
      const held = heldMaintenanceTurn(maintenanceKind)
      if (held) {
        throw Object.assign(new Error(`上一次连接检测的引擎回合仍在运行或尚未确认停止（会话 ${held.sessionId}）：运行中请等它结束；已停止待确认时，请先在设置页「确认已停止」再检测`), { status: 409 })
      }
    }
    const sid = `probe-${manifest.id}-${Date.now()}`
    if (gatewayProbe) probesStarting.set(maintenanceKind, sid)
    let timer = null
    try {
      const det = await adapter.detect?.()
      if (det?.installed !== false && adapter.checkKernelMcp?.() !== false && typeof adapter.createSession === 'function') {
        const opened = await adapter.createSession({ sessionId: sid, cwd: probeDirectory(workspaceDir), mcpServers: [] })
        if (typeof adapter.prompt === 'function') {
          // On record before the prompt goes out, with the engine session it goes to (a new session answers with its
          // ACP id); a failed write throws here, before anything is sent.
          if (gatewayProbe) {
            const acpSessionId = opened?.sessionId && String(opened.sessionId) !== sid ? String(opened.sessionId) : ''
            watchMaintenanceSends(adapter)
            maintenanceSends.set(sid, acpSessionId)
            beginMaintenanceTurn(maintenanceKind, { sessionId: sid, engine, via: 'adapter', acpSessionId })
          }
          const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`probe prompt exceeded ${RUN_TIMEOUT_MS} ms`)), RUN_TIMEOUT_MS) })
          try {
            await Promise.race([adapter.prompt(sid, 'Connectivity check from infinite-code. Reply with the single word OK. Do not call tools, do not touch files.'), late])
          } catch (err) {
            try { await adapter.cancel?.(sid) } catch {}
            throw err
          }
        }
      }
    } catch (err) {
      // Keep the stage the adapter already recorded (session/new, session/prompt); otherwise record the probe failure.
      try {
        const h = adapter.health?.()
        if (!h || h.state === 'available' || h.state === 'unknown') adapter.recordFailure?.(err, 'probe')
      } catch {}
      log?.warn?.('[core] probe-harness failed', { harness: manifest.id, error: String(err?.message || err).slice(0, 300) })
    } finally {
      clearTimeout(timer)
      maintenanceSends.delete(sid)
      if (probesStarting.get(maintenanceKind) === sid) probesStarting.delete(maintenanceKind)
      try { await adapter.discardSession?.(sid, { probe: true }) } catch {}
      // The adapter keeps a discarded session's stops; while one is unconfirmed the record stays (with what the adapter
      // can tell about it, for the next kernel).
      if (gatewayProbe) {
        const held = adapter.heldStops?.(sid) || []
        settleMaintenanceTurn(maintenanceKind, sid, { heldAt: clock(), ...(held[0]?.acpSessionId ? { acpSessionId: held[0].acpSessionId } : {}) })
      }
    }
    if (!adapter.onHermesCatalog && !isAdapterCatalogSuperseded(manifest.id, adapter) && Array.isArray(adapter.models) && adapter.models.length) {
      discovery.recordExternalModels(manifest.id, engine, adapter.models, {
        authoritative: discoveryStrategy(manifest) === 'acp-options',
        ...(adapter.authFingerprint ? { authFingerprint: adapter.authFingerprint } : {}),
        emitChange: true,
      })
    }
    const finalStatus = harnessStatus({
      manifest,
      adapter,
      noEngine: !adapters,
      discovery: discovery.getEntry(manifest.id),
      probing: discovery.isProbing(manifest.id),
      adapterCatalogSuperseded: isAdapterCatalogSuperseded(manifest.id, adapter),
    })
    return { id: manifest.id, status: finalStatus, harnesses: listAvailableHarnesses() }
  }

  // ---- Workbench RPC dispatcher ----
  async function dispatchRpc(name, input = {}, opts = {}) {
    // #59: the client's view (active topic, page sizes) rides the HTTP envelope so every `state` an RPC returns is
    // built for it; AsyncLocalStorage keeps concurrent RPCs from seeing each other's view.
    if (opts?.view && typeof opts.view === 'object' && rpcView.getStore() === undefined) return rpcView.run(opts.view, () => dispatchRpc(name, input))
    const payload = input && typeof input === 'object' ? input : {}
    switch (String(name || '')) {
      case 'get-state':
        return getStateSnapshot(payload)
      case 'get-diagnostics':
        return getDiagnostics()
      case 'get-model-catalog': return getModelCatalog(payload)
      case 'refresh-harnesses': {
        const target = String(payload.id || payload.harness || '').trim()
        if (!target || target === 'hermes' || target === 'hermes-acp') clearHarnessVersionCache()
        refreshCliVersions(target ? (registry?.get?.(target) || registry?.byEngine?.(target))?.id || target : '')
        checkLocalInstalls(target)
        const catalog = await getModelCatalog({ harness: target, refresh: payload.force !== false }, true)
        return { ...catalog, harnesses: listAvailableHarnesses(), state: getStateSnapshot() }
      }
      case 'probe-harness':
        return probeHarness(payload)
      case 'check-harness-updates': {
        const target = String(payload.id || payload.harness || '').trim()
        const results = await harnessUpdater.checkUpdates({ id: target, force: payload.force !== false })
        return { results, harnesses: listAvailableHarnesses(), state: getStateSnapshot() }
      }
      case 'update-harness': {
        const res = await harnessUpdater.updateHarness({ id: payload.id || payload.harness || '', wait: Boolean(payload.wait) })
        const harnesses = listAvailableHarnesses()
        const row = harnesses.find(h => h.id === res.id)
        return { ...res, status: row?.status || null, harnesses, state: getStateSnapshot() }
      }
      case 'list-team-skills':
        return { teamSkills: await collectTeamSkills(payload.projectId || '') }
      case 'get-retention-status':
        return {
          retentionDays: db.getSettings().retentionDays,
          wakeLogCount: db.listWakeLog(500).length,
          attachmentCount: db.countAttachments(),
          documentCount: db.countDocuments(),
          hygiene: hygieneService.status().last,
        }
      case 'run-retention-cleanup':
        return db.runRetentionCleanup(payload)
      // #150: status (last sweep, recent card cleanups, config, roots); a manual sweep is a dry run unless dryRun:false.
      case 'get-hygiene-status':
        return hygieneService.status()
      case 'run-hygiene-sweep':
        return compactHygieneReport(await hygieneService.sweep({ dryRun: payload.dryRun !== false, reason: 'manual' }))
      case 'save-hygiene-config':
        return { config: hygieneService.saveConfig(payload.config && typeof payload.config === 'object' ? payload.config : payload) }

      // Projects & read-only repo inspection
      case 'add-project':
        return { project: db.createProject(payload), state: getStateSnapshot() }
      case 'import-github-project':
        return importGithubProject(payload)
      case 'update-project':
        return { project: db.updateProject(payload.id || payload.projectId, payload), state: getStateSnapshot() }
      case 'delete-project':
        return {
          ...(await deleteProjectSafely({ projectId: payload.id || payload.projectId, dryRun: Boolean(payload.dryRun) })),
          state: getStateSnapshot(),
        }
      case 'inspect-repo':
        return inspectProjectRepo(payload)
      case 'project-branches': {
        const p = db.getProject(payload.projectId)
        if (!p?.repoPath) throw new Error('项目未配置 repoPath')
        return { branches: await listProjectBranches(p.repoPath) }
      }
      case 'project-tree': {
        const p = db.getProject(payload.projectId)
        if (!p?.repoPath) throw new Error('项目未配置 repoPath')
        return listProjectTree(p.repoPath, payload.path || '', { depth: payload.depth })
      }
      case 'project-file': {
        const p = db.getProject(payload.projectId)
        if (!p?.repoPath) throw new Error('项目未配置 repoPath')
        return readProjectFile(p.repoPath, payload.path || '')
      }
      case 'project-commits': {
        const p = db.getProject(payload.projectId)
        if (!p?.repoPath) throw new Error('项目未配置 repoPath')
        return { commits: await listProjectCommits(p.repoPath, { limit: payload.limit, branch: payload.branch }) }
      }
      case 'project-commit-diff': {
        const p = db.getProject(payload.projectId)
        if (!p?.repoPath) throw new Error('项目未配置 repoPath')
        return readProjectCommitDiff(p.repoPath, payload.sha)
      }

      // Agents & settings
      case 'save-agent':
        return { agent: db.saveAgent(payload), state: getStateSnapshot() }
      case 'delete-agent':
        return { ...db.deleteAgent(payload.id || payload.agentId), state: getStateSnapshot() }
      case 'resume-quota-pause':
        // #75: user-only (this RPC surface is the user's; no MCP tool exposes it).
        return { ...(await resumeQuotaPause({ agentId: payload.agentId || '', note: payload.note || '' })), state: getStateSnapshot() }
      case 'clear-agent-cooldowns': {
        const res = await releaseAgentCooldown({ agentId: payload.agentId, configId: payload.configId || '', by: 'user' })
        return { cooldowns: res.cooldowns, pauseClosed: res.pauseClosed, started: res.started, state: getStateSnapshot() }
      }
      case 'save-settings':
        return { settings: db.updateSettings(payload), state: getStateSnapshot() }
      case 'get-notifications':
        return notifications.get()
      case 'save-notifications':
        return notifications.save(payload)
      case 'test-notification':
        return notifications.test(payload.channel)
      // #64: autonomy switches / limits. User RPC only (no MCP tool exposes them, so the Chief cannot turn them).
      case 'get-autonomy-settings':
        return { autonomy: getAutonomy() }
      case 'save-autonomy-settings':
        return { autonomy: saveAutonomy(payload) }
      case 'quick-configure-chief':
        return { ...(await configureChief(payload, { caller: 'user' })), state: getStateSnapshot() }

      // Topics
      case 'create-topic':
        return { topic: db.createTopic(payload), state: getStateSnapshot() }
      case 'update-topic': {
        const patch = { ...payload }
        if (patch.title !== undefined && patch.isUserNamed === undefined) {
          patch.isUserNamed = true
        }
        return { topic: updateTopicSettings(payload.id || payload.topicId, patch), state: getStateSnapshot() }
      }
      case 'clear-topic-waiting': {
        const curTopic = db.getTopic(payload.topicId)
        const activeTopicCard = curTopic ? db.findActiveCard({ topicId: curTopic.id, kind: 'decision' }) : null
        if (activeTopicCard) {
          try {
            const now = clock()
            db.transitionCardStatus({
              cardId: activeTopicCard.id,
              expectedOfferId: activeTopicCard.offerId,
              allowMissingOffer: true,
              fromStatuses: ['open', 'put_aside'],
              toStatus: 'declined',
              actor: 'user',
              resolution: { action: 'decline', declinedReason: '用户清除话题待答复状态', offerId: activeTopicCard.offerId, actor: 'user', resolvedAt: now },
              declinedAt: now,
              putAsideAt: 0,
              eventKind: 'declined',
              eventPayload: { via: 'clear-topic-waiting' },
            })
          } catch {}
        }
        const patch = { waiting: null }
        if (curTopic?.brief && (curTopic.brief.waitingOnYou || curTopic.brief.waitingTitle || curTopic.brief.waitingRecommendation || curTopic.brief.waitingOptions?.length)) {
          patch.brief = {
            ...curTopic.brief,
            waitingTitle: '',
            waitingOnYou: '',
            waitingRecommendation: '',
            waitingOptions: [],
          }
        }
        return { topic: db.updateTopic(payload.topicId, patch), state: getStateSnapshot() }
      }
      case 'set-topic-executor':
        return { topic: setTopicExecutor(payload.topicId, payload.agentId), state: getStateSnapshot() }
      case 'set-topic-pinned':
        return { topic: db.setTopicPinned(payload.topicId, payload.pinned), state: getStateSnapshot() }
      case 'set-topic-autopilot':
        return { topic: updateTopicSettings(payload.topicId, { autopilot: Boolean(payload.autopilot) }), state: getStateSnapshot() }
      case 'delete-topic':
        return { ...(await deleteTopicSafely({ topicId: payload.id || payload.topicId })), state: getStateSnapshot() }
      // #59 topic archive / restore (audited), auto-archive scan (dryRun = preview), audit log, storage view + trim.
      case 'archive-topic': {
        const topicId = String(payload.topicId || payload.id || '')
        const want = payload.archived !== false
        const cur = db.getTopic(topicId)
        if (want && cur && (cur.running || activeTopicRuns.has(cur.id))) {
          throw Object.assign(new Error('话题正在运行，结束后再归档'), { status: 409 })
        }
        const res = db.setTopicArchived(topicId, want, { actor: 'user', reason: String(payload.reason || (want ? '用户手动归档' : '用户恢复')) })
        if (res.changed) emit(want ? 'core.topic.archived' : 'core.topic.restored', { topicId: res.topic.id, by: 'user' })
        return { topic: res.topic, changed: res.changed, state: getStateSnapshot() }
      }
      case 'run-topic-auto-archive':
        return { ...runTopicAutoArchive({ dryRun: payload.dryRun !== false, force: Boolean(payload.force) }), state: getStateSnapshot() }
      case 'list-topic-archive-log':
        return { log: db.listTopicArchiveLog({ limit: payload.limit, topicId: payload.topicId || '' }) }
      case 'list-topics-page':
        return db.listTopicsPage({ limit: payload.limit, cursor: payload.cursor || '', includeArchived: Boolean(payload.includeArchived), archivedOnly: Boolean(payload.archivedOnly) })
      case 'list-todos-page': {
        const res = db.listTodosPage({
          projectId: payload.projectId || '',
          phases: payload.phase ? [String(payload.phase)] : (Array.isArray(payload.phases) ? payload.phases : null),
          limit: payload.limit,
          cursor: payload.cursor || '',
          includeArchived: Boolean(payload.includeArchived),
          projection: 'card',
        })
        return { ...res, todos: res.todos.map(todoCardStub) }
      }
      case 'get-storage-stats':
        return { storage: db.storageStats({ logDir }), load: runtimeLoad() }
      case 'trim-storage':
        return db.trimStorage({ dryRun: payload.dryRun !== false, keepMessages: payload.keepMessages, keepChat: payload.keepChat })
      case 'list-topic-messages':
        return db.listTopicMessages(payload.topicId, payload)
      case 'send-topic-message': {
        // #59: a user message in an archived topic restores it first (audited), so the Chief's reply is woken,
        // listed and notified like any live topic. Automated sends never reach an archived topic (wakeManagingTopic).
        const tid = String(payload.topicId || '')
        const cur = tid ? db.getTopic(tid) : null
        let restored = false
        if (cur?.archived) {
          restored = db.setTopicArchived(cur.id, false, { actor: 'user', reason: '在已归档话题中发送消息，自动恢复' }).changed
          if (restored) emit('core.topic.restored', { topicId: cur.id, by: 'user', via: 'send' })
        }
        const sent = await sendTopicMessage(payload)
        return restored ? { ...sent, restored: true } : sent
      }
      case 'cancel-topic-queue-item': {
        const res = db.cancelTopicQueueItem(payload.id || payload.queueItemId)
        if (res.deleted && res.item) {
          for (const wid of collectMetaWakeIds(res.item.meta)) {
            db.updateWakeLog(wid, { status: 'dropped' }, { from: ['pending', 'delivered'] })
          }
          const remaining = db.listTopicQueue(res.item.topicId)
          const topic = db.getTopic(res.item.topicId)
          if (topic?.queuePaused && remaining.length === 0) {
            const updated = db.updateTopic(topic.id, { queuePaused: false })
            emit('core.topic.queue.resumed', { topicId: topic.id, topic: updated, reason: 'queue_emptied' })
            return { ...res, queuePaused: false, topic: updated }
          }
          if (topic) emit('core.topic.updated', { topicId: topic.id })
        }
        return res
      }
      case 'promote-topic-queue-item': {
        const queue = db.promoteTopicQueueItem(payload.topicId, payload.id || payload.queueItemId)
        emit('core.topic.updated', { topicId: payload.topicId })
        return { queue }
      }
      case 'stop-topic-run':
        return stopTopicRun(payload.topicId)
      case 'confirm-topic-stopped':
        return { ...(await confirmTopicStopped({ topicId: payload.topicId || payload.id })), state: getStateSnapshot() }
      case 'confirm-maintenance-stopped':
        return { ...confirmMaintenanceStopped(payload), state: getStateSnapshot() }
      case 'resume-topic-queue':
        return resumeTopicQueue(payload.topicId)
      case 'clear-topic-queue':
        return clearTopicQueue(payload.topicId)

      // Todos & Kanban actions
      case 'create-todo':
        return { ...(await createTodo(payload)), state: getStateSnapshot() }
      case 'get-todo-detail':
        return getTodoDetail(payload)
      case 'get-todo-conversation':
        return getTodoConversation(payload)
      case 'get-todo-diffs':
        return refreshTodoDiff(payload)
      case 'list-archived-todos':
        // #59: SQL filter + card projection (was: every row of every card parsed, then filtered in JS).
        return { todos: db.listTodosPage({ projectId: payload.projectId || '', archivedOnly: true, limit: 2000, projection: 'card' }).todos.map(todoCardStub) }
      case 'retry-merge':
        return { ...(await retryMerge(payload)), state: getStateSnapshot() }
      case 'todo-action': {
        const todoId = payload.todoId
        if (payload.agentId !== undefined || payload.agent_id !== undefined) {
          const todo = db.getTodo(todoId)
          if (todo) {
            assertAdhocAgentUnchanged(todo, payload.agentId)
            assertAdhocAgentUnchanged(todo, payload.agent_id)
          }
        }
        switch (payload.action) {
          case 'start_build':
            await startBuild({
              todoId,
              agentId: payload.agentId,
              configId: payload.configId,
              explicitConfig: Boolean(payload.configId),
              withPlan: Boolean(payload.withPlan),
              caller: 'user',
              humanApproved: Boolean(payload.humanApproved),
            })
            break
          case 'approve_deploy': {
            if (payload.offerId) {
              const { snapshot } = await getDeliverySnapshot({ todoId })
              if (snapshot.snapshotOfferId !== String(payload.offerId).trim()) {
                throw cardStaleOfferError({ cardId: todoId, expectedOfferId: snapshot.snapshotOfferId, providedOfferId: String(payload.offerId).trim() })
              }
            }
            await approveDeploy({ todoId, note: payload.note || '' })
            break
          }
          case 'retry_continue':
            await startBuild({
              todoId,
              configId: payload.configId,
              explicitConfig: Boolean(payload.configId),
              fresh: false,
              caller: 'user',
              humanApproved: Boolean(payload.humanApproved),
            })
            break
          case 'retry_fresh':
            await startBuild({
              todoId,
              configId: payload.configId,
              explicitConfig: Boolean(payload.configId),
              fresh: true,
              caller: 'user',
              humanApproved: Boolean(payload.humanApproved),
            })
            break
          case 'confirm_plan': {
            if (payload.offerId) {
              const { snapshot } = await getDeliverySnapshot({ todoId })
              if (snapshot.snapshotOfferId !== String(payload.offerId).trim()) {
                throw cardStaleOfferError({ cardId: todoId, expectedOfferId: snapshot.snapshotOfferId, providedOfferId: String(payload.offerId).trim() })
              }
            }
            await confirmPlan({
              todoId,
              note: payload.note || '',
              caller: 'user',
              humanApproved: Boolean(payload.humanApproved),
            })
            break
          }
          case 'answer_question':
            await answerQuestion({
              todoId,
              optionId: payload.optionId || '',
              optionIds: payload.optionIds,
              note: payload.note || '',
              answers: payload.answers,
              customText: payload.customText || payload.somethingElse || '',
              somethingElse: payload.somethingElse || '',
              offerId: payload.offerId || payload.offer_id || '',
              caller: 'user',
              humanApproved: Boolean(payload.humanApproved),
            })
            break
          case 'request_review':
            await runIndependentReview({ todoId, reviewerAgentId: payload.reviewerAgentId || '' })
            break
          case 'approve_merge': {
            if (payload.offerId) {
              const { snapshot } = await getDeliverySnapshot({ todoId })
              if (snapshot.snapshotOfferId !== String(payload.offerId).trim()) {
                throw cardStaleOfferError({ cardId: todoId, expectedOfferId: snapshot.snapshotOfferId, providedOfferId: String(payload.offerId).trim() })
              }
            }
            await mergeBuild({
              todoId,
              commitMessage: payload.note || '',
              force: Boolean(payload.force),
              caller: 'user',
              confirmUnreviewed: Boolean(payload.confirmUnreviewed),
            })
            break
          }
          case 'request_changes':
            await requestChanges({
              todoId,
              note: payload.note || '',
              caller: 'user',
              humanApproved: Boolean(payload.humanApproved),
            })
            break
          case 'message_todo':
            await messageTodo({
              todoId,
              note: payload.note || '',
              caller: 'user',
              humanApproved: Boolean(payload.humanApproved),
              interrupt: Boolean(payload.interrupt),
            })
            break
          case 'cancel_build':
            await cancelBuild({ todoId, discard: Boolean(payload.discard) })
            break
          case 'confirm_stopped':
            await confirmStopped({ todoId })
            break
          case 'complete': {
            if (payload.offerId) {
              const { snapshot } = await getDeliverySnapshot({ todoId })
              if (snapshot.snapshotOfferId !== String(payload.offerId).trim()) {
                throw cardStaleOfferError({ cardId: todoId, expectedOfferId: snapshot.snapshotOfferId, providedOfferId: String(payload.offerId).trim() })
              }
            }
            await completeTodo({ todoId, caller: 'user', force: Boolean(payload.force) })
            break
          }
          case 'close':
            await closeTodo({ todoId })
            break
          case 'delete': {
            // The state snapshot stays the response body (existing callers); the report rides along beside it.
            const todoDelete = await deleteTodoSafely({ todoId })
            return { ...getStateSnapshot(), todoDelete }
          }
          case 'reopen':
            await reopenTodo({ todoId })
            break
          case 'refresh_diff':
            await refreshTodoDiff({ todoId })
            break
          default:
            throw makeRpcError(`Unsupported todo action: ${payload.action}`, ERROR_CODES.RPC_BAD_INPUT, 400)
        }
        return getStateSnapshot()
      }

      // Memories
      case 'list-memories':
        return { memories: db.listMemories(payload), homeBudget: resolveMemoryHomeBudget(null, process.env) }
      case 'save-memory':
        return db.saveMemoryWithFeedback(payload, { actor: 'user', actorKind: 'user', source: 'ui' })
      case 'get-memory-governance':
        return db.memoryGovernance(payload)
      case 'curate-memories':
        return db.curateMemories(payload, { actor: 'user', actorKind: 'user', source: 'ui' })
      case 'delete-memory':
        return { memory: db.setMemoryArchived(payload.id || payload.memoryId, true, { actor: 'user', actorKind: 'user', source: 'ui' }) }
      case 'list-memory-history':
        return { history: db.listMemoryHistory(payload || {}), revision: db.getMemoryRevision() }
      case 'undo-memory-history':
        return db.undoMemoryHistory(payload?.historyId || payload?.id, { actor: 'user', actorKind: 'user', source: 'ui' })
      case 'merge-memories':
        return db.mergeMemories({ ...(payload || {}), actor: 'user', actorKind: 'user', source: 'ui' })
      case 'list-work-journal':
        return { entries: db.listWorkJournal(payload || {}) }
      case 'tidy-memories':
        return await tidyMemories(payload || {})

      // Documents
      case 'list-artifacts':
        return listArtifacts()
      case 'list-documents': {
        const documents = db.listDocuments(payload)
        return { documents: payload?.includeContent ? documents.map(documentForPreview) : documents }
      }
      case 'get-document':
        return { document: documentForPreview(db.getDocument(payload.id || payload.documentId)) }
      case 'save-document': {
        const existing = payload.id ? db.getDocument(payload.id) : null
        const artifactTopicId = (payload.kind ?? existing?.kind) === 'artifact' && (payload.topicId ?? existing?.topicId)
        const content = materializeMarkdown(payload.content, payload.projectId ?? existing?.projectId, 'document', payload.todoId ?? existing?.todoId, artifactTopicId)
        const document = db.saveDocument(typeof payload.content === 'string' ? { ...payload, content } : payload)
        if (document?.todoId) {
          const linkedTodo = db.getTodo(document.todoId)
          if (linkedTodo && linkedTodo.phase === 'review') {
            try {
              await syncTodoDeliveryCard(linkedTodo.id, { trigger: 'document_saved' })
            } catch {}
          } else if (linkedTodo && linkedTodo.phase === 'confirm' && db.findActiveCard({ todoId: linkedTodo.id, kind: 'plan' })) {
            try {
              await syncTodoPlanCard(linkedTodo.id, { trigger: 'document_saved' })
            } catch {}
          }
        }
        return { document: documentForPreview(document) }
      }
      case 'delete-document':
        return db.deleteDocument(payload.id || payload.documentId)

      // Schedules
      case 'list-schedules':
        return { schedules: db.listSchedules(payload) }
      case 'save-schedule':
        return { schedule: saveSchedule(payload) }
      case 'delete-schedule':
        return db.deleteSchedule(payload.id || payload.scheduleId)
      case 'trigger-schedule':
        return triggerSchedule(payload.id || payload.scheduleId)

      // Quotas & Token Usage
      case 'get-quota-gate':
        return { quotaGate: quotaGateDiagnostics() }
      case 'list-quota-providers': {
        const stored = db.listQuotaProviders()
        return { providers: (stored.length ? stored : DEFAULT_QUOTA_PROVIDERS).map(sanitizeQuotaProviderForUi) }
      }
      case 'save-quota-provider': {
        if (db.listQuotaProviders().length === 0) {
          ensureStoredQuotaProviders()
        }
        const saveInput = { ...(payload || {}) }
        if (saveInput.clearApiKey === true) {
          saveInput.apiKey = ''
        } else if (!String(saveInput.apiKey || '').trim()) {
          // Omit blank apiKey so editing label/baseUrl/toggle never wipes an already-stored secret.
          delete saveInput.apiKey
        } else {
          saveInput.apiKey = String(saveInput.apiKey).trim()
        }
        delete saveInput.clearApiKey
        return { provider: sanitizeQuotaProviderForUi(db.saveQuotaProvider(saveInput)) }
      }
      case 'delete-quota-provider':
        return db.deleteQuotaProvider(payload.id || payload.providerId)
      case 'refresh-quota-provider': {
        const targetId = String(payload.id || payload.providerId || '')
        const defaultIds = new Set(DEFAULT_QUOTA_PROVIDERS.map(d => d.id))
        if (db.listQuotaProviders().length === 0 && targetId && defaultIds.has(targetId)) {
          ensureStoredQuotaProviders()
        }
        const storedRow = targetId ? db.getQuotaProvider(targetId) : null
        const rawProbe = await probeSingleQuotaProvider(storedRow || payload, quotaProbeOptions())
        if (!storedRow) return { probe: rawProbe }
        const current = db.saveQuotaProbeResultIfCurrent(storedRow, rawProbe, mergeQuotaProbeResult)
        if (!current) return { probe: null }
        return {
          probe: current.status,
          provider: sanitizeQuotaProviderForUi(current),
        }
      }
      case 'refresh-all-quotas': {
        const stored = ensureStoredQuotaProviders()
        const rawProbes = await probeAllQuotaProviders(stored, quotaProbeOptions())
        const byId = new Map(stored.map(r => [r.id, r]))
        const probes = []
        const providers = []
        for (const raw of rawProbes) {
          const snapshot = byId.get(raw.id)
          if (!snapshot) continue
          const current = db.saveQuotaProbeResultIfCurrent(snapshot, raw, mergeQuotaProbeResult)
          if (!current) continue
          probes.push(current.status)
          providers.push(sanitizeQuotaProviderForUi(current))
        }
        return { probes, providers }
      }
      case 'get-token-usage': {
        const records = db.listUsageRecords({ sinceMs: Number(payload.sinceMs || 0), limit: payload.limit == null ? null : Number(payload.limit) })
        const adhocId = db.getAdhocProject().id
        for (const record of records) if (record.projectId === adhocId) record.projectId = ''
        return summarizeLocalTokenUsage(records, { windowMs: Number(payload.windowMs || 0), range: String(payload.range || ''), nowMs: clock() })
      }

      // Search
      case 'search-workspace': {
        const dbHits = db.searchWorkspace(payload.query, { projectId: payload.projectId || '', limit: payload.limit })
        let codeHits = []
        if (payload.projectId) {
          const p = db.getProject(payload.projectId)
          if (p?.repoPath) codeHits = await searchProjectFiles(p.repoPath, payload.query, { limit: payload.limit })
        }
        return { ...dbHits, code: codeHits }
      }

      case 'list-mcp-tools':
        return { tools: [...tools.values()].map(({ name: n, description, readOnly, inputSchema }) => ({ name: n, description, readOnly, inputSchema })) }

      // #66 global skill library review (files under <dataDir>/skills; no MCP tool, UI pending a later card)
      case 'list-global-skills':
      case 'review-global-skill':
        try {
          const lib = createSkillLibrary({ dataDir })
          if (name === 'review-global-skill') return { skill: lib.reviewGlobalSkill({ name: payload.name, status: payload.status, reviewer: payload.reviewer || 'user' }) }
          const ingest = lib.ingestInbox({ resolveTodo: id => db.getTodo(id) })
          return { root: lib.root, ingest, skills: lib.listGlobalSkills({ status: payload.status || '' }) }
        } catch (err) {
          throw makeRpcError(String(err?.message || err), ERROR_CODES.RPC_BAD_INPUT, 400)
        }

      // #60 GitHub repo list via the local gh login (no token leaves the module; failures come back as
      // { ok:false, code: GH_* } so the dialog falls back to manual input)
      case 'list-github-repos':
        return listGithubRepos({
          query: payload.query || '',
          owner: payload.owner || '',
          offset: payload.offset || 0,
          limit: payload.limit || 50,
          refresh: Boolean(payload.refresh),
          log,
        })

      // #248 (OPT-1 Slice 1): declarative decision/delivery/plan/note cards & host-authoritative delivery snapshots
      case 'list-cards':
        return listCards(payload)
      case 'get-card':
        return getCard(payload)
      case 'create-card': {
        const { caller: _ignoredCaller, callerAgentId: _ignoredAgent, callerSessionId: _ignoredSession, ...restPayload } = payload
        return { ...(await createCard({ ...restPayload, caller: 'user' })), state: getStateSnapshot() }
      }
      case 'resolve-card': {
        const { caller: _ignoredCaller, ...restPayload } = payload
        return { ...(await resolveCard({ ...restPayload, caller: 'user' })), state: getStateSnapshot() }
      }
      case 'put-aside-card': {
        const { caller: _ignoredCaller, ...restPayload } = payload
        return { ...(await putAsideCard({ ...restPayload, caller: 'user' })), state: getStateSnapshot() }
      }
      case 'reopen-card': {
        const { caller: _ignoredCaller, ...restPayload } = payload
        return { ...(await reopenCard({ ...restPayload, caller: 'user' })), state: getStateSnapshot() }
      }
      case 'decline-card': {
        const { caller: _ignoredCaller, ...restPayload } = payload
        return { ...(await declineCard({ ...restPayload, caller: 'user' })), state: getStateSnapshot() }
      }
      case 'critique-card': {
        const { caller: _ignoredCaller, ...restPayload } = payload
        return { ...(await critiqueCard({ ...restPayload, caller: 'user' })), state: getStateSnapshot() }
      }
      case 'get-delivery-snapshot':
        return getDeliverySnapshot({
          todoId: payload.todoId || payload.todo_id || '',
          projectId: payload.projectId || payload.project_id || '',
          topicId: payload.topicId || payload.topic_id || '',
          includeCompleted: Boolean(payload.includeCompleted ?? payload.include_completed),
          limit: payload.limit,
        })

      case 'compact-topic-session':
        return compactTopicSession(payload)
      case 'set-topic-model': return setTopicModel(payload) // #68; one line in place of the blank one = zero line drift
      default:
        throw makeRpcError(`RPC not found: ${name}`, ERROR_CODES.RPC_NOT_FOUND, 404)
    }
  }

  function pruneTidyPlans(now = clock(), maxSize = 16) {
    for (const [id, plan] of pendingTidyPlans) {
      if (now > plan.expiresAt) pendingTidyPlans.delete(id)
    }
    while (pendingTidyPlans.size > maxSize) {
      pendingTidyPlans.delete(pendingTidyPlans.keys().next().value)
    }
  }

  // ── #130: maintenance turns (memory tidy-up, harness probes) ─────────────────────────────────────────────────
  // Each opens a temporary engine session outside any card or topic. On a Hermes gateway its turn can outlive a
  // timeout, its process or this kernel, and nothing on the wire then proves it ended. So it is on record (kv_state,
  // one entry per kind) before its prompt goes out, and while that record is held the next turn of the same kind opens
  // no session and sends no prompt. Only the turn's own terminal evidence or the user's confirmation
  // (confirm-maintenance-stopped) clears it. Writing the record fails closed: no record, no prompt.
  const MAINTENANCE_TURNS_KV = 'maintenance_turns'
  const maintenanceBootId = randomBytes(6).toString('hex')
  const MAINTENANCE_STOP_HINT = '请先在引擎侧确认该会话已没有运行或排队的回合，再点「确认已停止」；确认前不会再开新的维护会话或发送请求。'

  function maintenanceTurns() {
    const map = db.getKv(MAINTENANCE_TURNS_KV, {})
    return map && typeof map === 'object' ? { ...map } : {}
  }

  function writeMaintenanceTurns(map) {
    if (Object.keys(map).length) db.setKv(MAINTENANCE_TURNS_KV, map)
    else db.deleteKv(MAINTENANCE_TURNS_KV)
  }

  function maintenanceRecord(kind) {
    const rec = maintenanceTurns()[kind]
    return rec?.sessionId ? rec : null
  }

  // Throws when the record cannot be written; the caller has sent nothing yet. An adapter-only session (probe) also
  // records the engine session its prompt goes to: after a kernel crash that is all the user can check it against.
  function beginMaintenanceTurn(kind, { sessionId, engine, via, acpSessionId = '' }) {
    if (via === 'adapter') adapterMaintenance.add(String(sessionId))
    writeMaintenanceTurns({
      ...maintenanceTurns(),
      [kind]: {
        kind, sessionId: String(sessionId), engine: String(engine || ''), via, bootId: maintenanceBootId, startedAt: clock(),
        ...(acpSessionId ? { acpSessionId: String(acpSessionId) } : {}),
      },
    })
  }

  // An adapter-only maintenance turn may go only to the engine session on its record. The adapter asks its listeners
  // right before writing session/prompt (the in-flight record, fail closed); if the session was reopened in between
  // (the process went away after it was opened), the turn would run where the record does not point, so it is
  // refused and nothing is sent. Sessions not listed here are not this check's concern.
  const maintenanceSends = new Map() // kernel session id -> recorded engine session id
  const adapterMaintenance = new Set() // this kernel's adapter-only maintenance sessions still on record
  // #130 round 9: probe kind -> kernel session id, from the probe's start until its prompt is on the adapter's in-flight
  // record (or the probe ends). From there the in-flight record, then the stop, show the turn (maintenanceTurnPending).
  const probesStarting = new Map()
  const maintenanceWatched = new WeakSet()
  function watchMaintenanceSends(adapter) {
    if (typeof adapter?.onStopChange !== 'function' || maintenanceWatched.has(adapter)) return
    maintenanceWatched.add(adapter)
    adapter.onStopChange(({ sessionId }) => {
      const sid = String(sessionId || '')
      if (adapterMaintenance.has(sid)) finishLateMaintenance(adapter, sid)
      if (!maintenanceSends.has(sid)) return true
      const recorded = maintenanceSends.get(sid)
      if ((adapter.inflightGatewayPrompts?.() || []).some(t => t.kernelId === sid && t.acpId === recorded)) {
        for (const [kind, starting] of probesStarting) if (starting === sid) probesStarting.delete(kind)
      }
      return (adapter.inflightGatewayPrompts?.() || []).every(t => t.kernelId !== sid || t.acpId === recorded)
    })
  }

  // #130 round 7: the original turn's own reply (late, after both cancel graces) or the user's acknowledgement just
  // released the adapter's stop. A record that was held (heldAt: the probe ended with its stop unconfirmed) is finished
  // on record right here, so a restart does not report it again. A record without heldAt is a turn still in flight
  // (its prompt about to go out, or sent and not yet answered); an empty pendingCancellation proves nothing there.
  function finishLateMaintenance(adapter, sid) {
    try {
      const rec = Object.values(maintenanceTurns())
        .find(r => r?.sessionId === sid && r.via === 'adapter' && r.bootId === maintenanceBootId)
      if (!rec?.heldAt || adapter.pendingCancellation?.(sid)) return
      finishMaintenanceTurn(rec)
    } catch (err) {
      log?.warn?.('[core] maintenance late finish failed', { sessionId: sid, error: String(err?.message || err) })
    }
  }

  // A runtime session (tidy-up) answers from the runtime's records, a stop restored from the previous kernel included.
  // An adapter-only session (probe) can be judged only by the adapter that ran it: one left by a previous kernel stays.
  function maintenanceTurnPending(rec) {
    if (rec.via === 'runtime') return Boolean(runtime?.pendingCancellation?.(rec.sessionId) || runtime?.isRunning?.(rec.sessionId))
    if (rec.bootId !== maintenanceBootId) return true
    // #130 round 9: a prompt still in flight has no stop yet (an empty pendingCancellation proves nothing there); only
    // its own reply or a stop record follows it.
    const adapter = adapterForEngine(rec.engine)
    if ((adapter?.inflightGatewayPrompts?.() || []).some(t => t.kernelId === rec.sessionId)) return true
    return Boolean(adapter?.pendingCancellation?.(rec.sessionId))
  }

  function finishMaintenanceTurn(rec) {
    adapterMaintenance.delete(rec.sessionId)
    const map = maintenanceTurns()
    if (map[rec.kind]?.sessionId === rec.sessionId) {
      delete map[rec.kind]
      writeMaintenanceTurns(map)
    }
    if (rec.via !== 'runtime') return
    try { runtime?.remove?.(rec.sessionId) } catch (err) {
      log?.warn?.('[core] maintenance session remove failed', { kind: rec.kind, sessionId: rec.sessionId, error: String(err?.message || err) })
    }
  }

  // The held record of this kind, or null once its turn has ended (its record and session are cleared on the way).
  function heldMaintenanceTurn(kind) {
    const rec = maintenanceRecord(kind)
    if (!rec) return null
    if (maintenanceTurnPending(rec)) return rec
    finishMaintenanceTurn(rec)
    return null
  }

  // After a maintenance turn returned: its record and session go only when nothing is left unconfirmed.
  function settleMaintenanceTurn(kind, sessionId, extra = {}) {
    const rec = maintenanceRecord(kind)
    if (rec?.sessionId !== sessionId) return
    if (!maintenanceTurnPending(rec)) return finishMaintenanceTurn(rec)
    if (Object.keys(extra).length) writeMaintenanceTurns({ ...maintenanceTurns(), [kind]: { ...rec, ...extra } })
  }

  // get-state: maintenance turns whose stop is unconfirmed (a running one is not listed).
  function maintenanceStopView() {
    const items = []
    for (const rec of Object.values(maintenanceTurns())) {
      if (!rec?.sessionId) continue
      let held = []
      let acknowledgeable = false
      if (rec.via === 'runtime') {
        const status = runtime?.stopStatus?.(rec.sessionId)
        if (!status?.pending) continue
        held = status.held
        acknowledgeable = status.acknowledgeable
      } else if (rec.bootId !== maintenanceBootId) {
        held = [{ acpSessionId: rec.acpSessionId || '', reason: rec.heldAt ? 'kernel-restart' : 'kernel-crash', since: rec.heldAt || rec.startedAt }]
        acknowledgeable = true
      } else {
        const adapter = adapterForEngine(rec.engine)
        if (!adapter?.pendingCancellation?.(rec.sessionId)) continue
        held = adapter.heldStops?.(rec.sessionId) || []
        acknowledgeable = held.length > 0
      }
      items.push({
        kind: rec.kind, sessionId: rec.sessionId, engine: rec.engine, startedAt: rec.startedAt,
        acknowledgeable, held, reason: unconfirmedStopText({ held }), hint: MAINTENANCE_STOP_HINT,
      })
    }
    return items
  }

  // The user's confirmation that the engine turn behind a held maintenance session has ended. The exact session ID
  // must match the record; nothing is sent to the engine. Then the record goes and the next turn of that kind may run.
  function confirmMaintenanceStopped({ kind = '', sessionId = '' } = {}) {
    const rec = maintenanceRecord(String(kind || ''))
    if (!rec) throw Object.assign(new Error('没有需要人工确认的维护会话'), { status: 409 })
    if (String(sessionId || '') !== rec.sessionId) throw Object.assign(new Error('会话 ID 与待确认的维护会话不一致'), { status: 409 })
    if (rec.via === 'runtime') {
      const res = runtime?.acknowledgeStop?.(rec.sessionId)
      if (!res?.ok) throw Object.assign(new Error(res?.error || '确认停止失败'), { status: 409 })
      if (res.pending) throw Object.assign(new Error('取消仍在等待原回合应答，请稍后再确认'), { status: 409 })
    } else if (rec.bootId === maintenanceBootId) {
      // #130 round 9: only a stop the probe ended with (heldAt), no longer in flight, that the adapter holds
      // unconfirmed. A turn still running, a probe not yet wound up, or a cancel inside its graces is not confirmable.
      const adapter = adapterForEngine(rec.engine)
      const inFlight = (adapter?.inflightGatewayPrompts?.() || []).some(t => t.kernelId === rec.sessionId)
      const stopped = Boolean(adapter?.pendingCancellation?.(rec.sessionId))
      const held = stopped ? adapter.heldStops?.(rec.sessionId) || [] : []
      if (!rec.heldAt || inFlight || !held.length) {
        const why = inFlight || !rec.heldAt ? '该连接检测仍在运行或尚未收尾，请等它结束后再确认'
          : stopped ? '取消仍在等待原回合应答，请稍后再确认' : '该连接检测没有待确认的停止，可直接重新检测'
        throw Object.assign(new Error(why), { status: 409 })
      }
      adapter.acknowledgeStop?.(rec.sessionId)
    }
    finishMaintenanceTurn(rec)
    emit('core.maintenance.stop.confirmed', { kind: rec.kind, sessionId: rec.sessionId })
    return { ok: true, kind: rec.kind, sessionId: rec.sessionId }
  }

  async function tidyMemories({ projectId = '', dryRun = false, planId = '', agentId = '', timeoutMs = 90_000 } = {}) {
    if (tidyMemoriesInFlight) {
      throw makeRpcError('记忆整理正在运行中，请稍候完成后再试', ERROR_CODES.RPC_BAD_INPUT, 409)
    }
    const pid = String(projectId || '').trim()
    const cleanPlanId = String(planId || '').trim()
    if (cleanPlanId && !dryRun) {
      pruneTidyPlans()
      const plan = pendingTidyPlans.get(cleanPlanId)
      if (!plan) {
        throw makeRpcError('整理预览已过期或不存在，请重新扫描预览', ERROR_CODES.RPC_BAD_INPUT, 409)
      }
      if (plan.projectId !== pid) {
        throw makeRpcError('整理预览与当前项目不匹配，请重新扫描预览', ERROR_CODES.RPC_BAD_INPUT, 409)
      }
      pendingTidyPlans.delete(cleanPlanId)
      const res = db.applyTidyUpOps(plan.accepted, { actor: 'user', source: 'tidy-memories-confirm' })
      emit('core.memory.tidied', { projectId: pid, archivedCount: res.archivedCount, revision: res.revision })
      return {
        ok: true,
        dryRun: false,
        planId: cleanPlanId,
        candidates: plan.candidates,
        maxDelete: plan.maxDelete,
        accepted: plan.accepted,
        skipped: plan.skipped,
        ...res,
        message: res.archivedCount > 0 ? `已安全归档 ${res.archivedCount} 条重复/过期记忆（可在历史记录中撤销）` : '待整理条目在写入前已变更，未执行归档',
      }
    }
    const rt = ensureRuntimeAvailable()
    const rows = db.listMemories({ status: 'approved', archived: 'exclude', limit: 200 })
      .filter(m => !pid || m.scope === 'global' || (m.scope === 'project' && m.scopeId === pid))
    if (rows.length < 2) {
      return { ok: true, dryRun: Boolean(dryRun), candidates: rows.length, accepted: [], skipped: [], applied: [], drifted: [], archivedCount: 0, message: '当前可整理记忆不足 2 条，无需整理' }
    }
    const snapshots = snapshotMemoriesForTidy(rows)
    const settings = db.getSettings()
    const chief = pickAgentByRole(agentId || settings.chiefAgentId, 'chief')
    const pick = pickStartConfig({
      agent: chief || { harness: defaultHarness, authMode: 'native' },
      cooldowns: chief ? db.listCooldownsForAgent(chief.id) : [],
      quotaSnapshots: db.listQuotaProviders(),
      nowMs: clock(),
    })
    const engine = resolveRuntimeEngine(pick.config.harness)
    if (harnessUpdater.isUpdating(engine)) {
      throw Object.assign(new Error(`引擎 ${engine} 正在更新中，请等待更新完成后再试`), { status: 409, code: 'HARNESS_UPDATE_IN_PROGRESS' })
    }
    // #130: a previous tidy-up turn still unconfirmed keeps its session; no second session or prompt beside it.
    const held = heldMaintenanceTurn('tidy')
    if (held) {
      throw makeRpcError(`上一次记忆整理的引擎回合尚未确认停止（会话 ${held.sessionId}），已保留该会话；请先在记忆页「确认已停止」再整理`, ERROR_CODES.RPC_BAD_INPUT, 409)
    }
    tidyMemoriesInFlight = true
    let tempSid = ''
    // Appended to a failed result when the turn is left unconfirmed (its session and record are kept).
    const heldNote = () => (tempSid && runtime?.pendingCancellation?.(tempSid)
      ? `；引擎未确认停止，已保留整理会话 ${tempSid}，确认前不会再发起整理（记忆页「确认已停止」）`
      : '')
    try {
      const session = rt.createSession({
        title: 'Tidy-up memories (subtractive)',
        agent: engine,
        cwd: workspaceDir,
        modelConfig: { ...pick.config, disableMcp: true },
        role: 'tidy',
      })
      tempSid = session.id
      // On record before the prompt goes out; a failed write throws here, before anything is sent.
      beginMaintenanceTurn('tidy', { sessionId: tempSid, engine, via: 'runtime' })
      const prompt = buildTidyUpPrompt(snapshots)
      const budgetMs = Math.max(500, Number(timeoutMs) || 90_000)
      let timer = null
      let timedOut = false
      let run
      try {
        run = await Promise.race([
          rt.run(tempSid, prompt, { memoryIncluded: true, modelConfig: { ...pick.config, disableMcp: true }, wait: true, timeoutMs: budgetMs }),
          new Promise(resolve => {
            timer = setTimeout(() => { timedOut = true; resolve(null) }, budgetMs)
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
      if (timedOut) {
        try { await rt.stop?.(tempSid) } catch {}
        // The cancel graces decide: confirmed (the session goes) or held (it stays, on record, until confirmed).
        try { await rt.waitForStop?.(tempSid) } catch {}
        return { ok: false, dryRun: Boolean(dryRun), candidates: snapshots.length, maxDelete: 0, accepted: [], skipped: [], applied: [], drifted: [], archivedCount: 0, message: `记忆整理超时（${Math.round(budgetMs / 1000)}s），未修改任何记忆${heldNote()}` }
      }
      if (run?.status !== 'completed') {
        return { ok: false, dryRun: Boolean(dryRun), candidates: snapshots.length, maxDelete: 0, accepted: [], skipped: [], applied: [], drifted: [], archivedCount: 0, message: `记忆整理未完成（${run?.error || run?.status || '未知状态'}），未修改任何记忆${heldNote()}` }
      }
      const reply = readLastAssistantReply(tempSid)
      const check = validateTidyUpOps(reply, snapshots)
      if (!check.parsed) {
        return { ok: false, dryRun: Boolean(dryRun), candidates: snapshots.length, maxDelete: check.maxDelete, accepted: [], skipped: check.skipped, applied: [], drifted: [], archivedCount: 0, message: '整理模型未返回合法 JSON 操作数组，未修改任何记忆' }
      }
      if (dryRun || !check.accepted.length) {
        let issuedPlanId = ''
        if (dryRun && check.accepted.length) {
          pruneTidyPlans(clock(), 15)
          issuedPlanId = `tidy_${randomBytes(8).toString('hex')}`
          pendingTidyPlans.set(issuedPlanId, {
            projectId: pid,
            accepted: check.accepted,
            maxDelete: check.maxDelete,
            candidates: snapshots.length,
            skipped: check.skipped,
            expiresAt: clock() + TIDY_PLAN_TTL_MS,
          })
        }
        return {
          ok: true,
          dryRun: Boolean(dryRun),
          ...(issuedPlanId ? { planId: issuedPlanId } : {}),
          candidates: snapshots.length,
          maxDelete: check.maxDelete,
          accepted: check.accepted,
          skipped: check.skipped,
          applied: [],
          drifted: [],
          archivedCount: 0,
          message: check.accepted.length ? `预览完成：建议归档 ${check.deleteCount} 条记忆` : '当前记忆很整洁，无需归档',
        }
      }
      const res = db.applyTidyUpOps(check.accepted, { actor: chief?.id || 'chief', source: 'tidy-memories' })
      emit('core.memory.tidied', { projectId: pid, archivedCount: res.archivedCount, revision: res.revision })
      return {
        ok: true,
        dryRun: false,
        candidates: snapshots.length,
        maxDelete: check.maxDelete,
        accepted: check.accepted,
        skipped: check.skipped,
        ...res,
        message: res.archivedCount > 0 ? `已安全归档 ${res.archivedCount} 条重复/过期记忆（可在历史记录中撤销）` : '待整理条目在写入前已变更，未执行归档',
      }
    } finally {
      tidyMemoriesInFlight = false
      if (tempSid && maintenanceRecord('tidy')?.sessionId === tempSid) settleMaintenanceTurn('tidy', tempSid)
      else if (tempSid && !runtime?.pendingCancellation?.(tempSid)) {
        // Never put on record (the write failed): nothing was sent.
        try { rt.remove?.(tempSid) } catch (err) {
          log?.warn?.('[core] tidy session remove failed', { sessionId: tempSid, error: String(err?.message || err) })
        }
      }
    }
  }

  // Stop producers synchronously before runtime.shutdown() starts cancelling turns.
  // Polls already awaiting an engine or a quota probe recheck this flag on return.
  function beginShutdown() {
    if (shuttingDown) return
    shuttingDown = true
    for (const pending of preparingRuns.values()) {
      for (const entry of pending) entry.cancelled = true
    }
    if (scheduleTimer) {
      clearInterval(scheduleTimer)
      scheduleTimer = null
    }
    if (watchdogTimer) {
      clearInterval(watchdogTimer)
      watchdogTimer = null
    }
    if (hygieneStartupTimer) {
      clearTimeout(hygieneStartupTimer)
      hygieneStartupTimer = null
    }
    if (outboxRetryTimer) {
      clearTimeout(outboxRetryTimer)
      outboxRetryTimer = null
    }
  }

  function dispose() {
    if (disposed) return
    beginShutdown()
    disposed = true
    notifications.dispose()
    runtime?.setColdPromptProvider?.(null)
    stallWatch.clear()
    sessionActivity.clear()
    topicStallWatch.clear()
    diagnosingTopicRuns.clear()
    outboxConflicts.clear()
    outboxHeldByStop.clear()
    todoOutboxInFlight.clear()
    pendingBuildGateCache.clear()
    pendingReviewNudges.clear()
    for (const g of activeGates.values()) {
      try { g.ac.abort() } catch {}
    }
    activeGates.clear()
    for (const sid of activePlanCritiques.keys()) {
      try { runtime?.remove?.(sid) } catch {}
    }
    activePlanCritiques.clear()
    reservingBuilds.clear()
    reservingReviews.clear()
    unsettledSessions.clear()
    rawCumulativeUsageStates.clear()
    try { for (const unsub of unsubscribeCatalogs) unsub?.(); discovery.dispose() } catch {}
    try { harnessUpdater.dispose() } catch {}
    try { abortController.abort() } catch {}
    hygieneService.close()
    db.close()
  }

  // ── #56: manual context compaction of a Chief topic's engine session ─────────────────────────────────────────
  // Callers: the `compact-topic-session` RPC behind the user's「立即压缩」button, and autoCompactTopic below, which only
  // runs when the kernel was started with autoCompact (opt-in; off by default).
  // The engine work is adapter.compact() (ACP has no compact RPC: it sends the advertised /compact or /compress
  // slash command, bounded by the manifest's timeouts.compactMs). Figures before/after come from the topic's
  // modelState (fed by usage_update); "after" is only what the engine itself reported during the compaction turn.
  const compactingSessions = new Map() // engine sessionId -> startedAt; one compaction per session at a time

  function compactError(message, fields) {
    return Object.assign(new Error(message), fields)
  }

  function topicContextFigures(modelState) {
    const ms = enrichModelStateWithContext(modelState, {
      warnPercent: db.getSettings().contextWarnPercent,
      modelWindows: collectKnownModelWindows(),
    })
    const a = ms?.contextAlert || evaluateContextThreshold({ warnPercent: db.getSettings().contextWarnPercent })
    // A reported 0 is "not reported" (some engine routes send usage_update{used:0} every turn); never echo it as a
    // real before/after figure.
    const used = Number(a.contextUsed) > 0 ? a.contextUsed : null
    return {
      contextUsed: used,
      contextWindow: a.contextWindow ?? null,
      percent: used === null ? null : (a.percent ?? null),
      thresholdPercent: a.thresholdPercent ?? null,
      status: used === null ? (a.contextWindow ? 'known' : 'unknown') : (a.status || 'unknown'),
    }
  }

  function topicCompactionTarget(topic) {
    const agent = topic?.chiefAgentId ? db.getAgent(topic.chiefAgentId) : null
    const harness = String(agent?.harness || db.getSettings().defaultHarness || defaultHarness || 'hermes-acp')
    const sessionAgent = topic?.sessionId && typeof runtime?.getSession === 'function'
      ? String(runtime.getSession(topic.sessionId)?.agent || '')
      : ''
    const engine = sessionAgent || resolveRuntimeEngine(harness)
    let manifest = registry?.get?.(harness) || null
    if (!manifest && registry?.list) {
      manifest = registry.list().find(m => (m._meta?.['infinite-code']?.engine || stripAcpSuffix(m.id)) === engine) || null
    }
    const meta = manifest?._meta?.['infinite-code'] || {}
    const compaction = meta.capabilities?.compaction === undefined ? null : meta.capabilities.compaction
    const compactMs = Number(meta.timeouts?.compactMs) > 0 ? Number(meta.timeouts.compactMs) : null
    const protocol = meta.protocol || 'acp'
    const adapter = adapterForEngine(engine)
    const harnessId = manifest?.id || harness
    let reason = ''
    if (!adapters) reason = '内核以 --no-engine 启动，没有挂载任何引擎'
    else if (!adapter || typeof adapter.compact !== 'function') reason = `引擎 ${engine} 未安装或不提供压缩接口`
    else if (protocol === 'stream-json') reason = `${harnessId} 属 stream-json 引擎：每条提示一个进程，没有常驻会话可压缩`
    else if (compaction === false) reason = `${harnessId} 的清单声明 capabilities.compaction=false（引擎不支持主动压缩）`
    return { agent, harness: harnessId, engine, adapter, protocol, compaction, compactMs, supported: !reason, reason }
  }

  // With autoCompact on, a topic's messages and wakes queue while its session compacts (drainTopicQueue, mustQueue,
  // chiefIdle) and are delivered once the compaction is over, whatever its outcome, so nothing interleaves with it.
  function topicCompacting(topic) {
    return Boolean(autoCompact && topic?.sessionId && compactingSessions.has(String(topic.sessionId)))
  }

  async function compactTopicSession(input = {}, options = {}) {
    try {
      return await runTopicCompaction(input, options)
    } finally {
      const topicId = String(input?.topicId || '').trim()
      if (autoCompact && topicId && !input?.dryRun && !shuttingDown) {
        drainTopicQueue(topicId).catch(err => log?.warn?.('[core] topic queue drain after compaction failed', { topicId, error: String(err?.message || err) }))
      }
    }
  }

  async function runTopicCompaction(input = {}, { auto = false } = {}) {
    const topicId = String(input?.topicId || '').trim()
    if (!topicId) throw makeRpcError('compact-topic-session: topicId is required', ERROR_CODES.RPC_BAD_INPUT, 400)
    const topic = db.getTopic(topicId)
    if (!topic) throw makeRpcError(`Topic not found: ${topicId}`, ERROR_CODES.RPC_BAD_INPUT, 404)
    const target = topicCompactionTarget(topic)
    const sessionId = String(topic.sessionId || '')
    const before = topicContextFigures(topic.modelState)
    const capability = {
      topicId,
      sessionId,
      harness: target.harness,
      engine: target.engine,
      supported: target.supported,
      reason: target.reason,
      compactMs: target.compactMs,
      compacting: Boolean(sessionId && compactingSessions.has(sessionId)),
      hasSession: Boolean(sessionId),
    }
    if (input?.dryRun) return { dryRun: true, ...capability, before }
    // #130: /compact is a new prompt; it does not go out around a turn that may still run in the gateway.
    assertTopicStopConfirmed(topic, '话题的上一回合尚未确认停止，暂不能压缩')

    if (!target.supported) {
      throw compactError(`无法压缩：${target.reason}`, { code: 'COMPACT_UNSUPPORTED', status: 409, reason: target.reason })
    }
    if (!sessionId) {
      throw compactError('无法压缩：该话题还没有引擎会话（尚未和总管对话过），没有可压缩的上下文', { code: 'COMPACT_NO_SESSION', status: 409 })
    }
    if (compactingSessions.has(sessionId)) {
      throw compactError('该会话已有一次压缩在进行，请等它结束', { code: 'COMPACT_IN_PROGRESS', status: 409 })
    }
    if (topic.running || runtime?.isRunning?.(sessionId)) {
      throw compactError('总管正在运行本轮对话，等本轮结束（或先停止）后再压缩', { code: 'COMPACT_TOPIC_BUSY', status: 409 })
    }

    const startedAt = clock()
    compactingSessions.set(sessionId, startedAt)
    emit('core.topic.compact.started', { topicId, sessionId, engine: target.engine })
    let reported = null
    const off = typeof target.adapter.onUpdate === 'function'
      ? target.adapter.onUpdate(ev => {
          if (String(ev?.sessionId || '') !== sessionId || ev?.type !== 'usage') return
          const used = parseContextUsed(ev.usage?.contextUsed)
          if (used === null || used === 0) return
          reported = { contextUsed: used, contextSize: parseContextWindow(ev.usage?.contextSize) ?? null }
        })
      : null
    let result
    try {
      result = await target.adapter.compact(sessionId, { instruction: String(input?.instruction || '') })
    } catch (err) {
      const durationMs = clock() - startedAt
      const msg = String(err?.message || err)
      emit('core.topic.compact.failed', { topicId, sessionId, durationMs, error: msg.slice(0, 300) })
      if (err?.code === 'ACP_TIMEOUT') {
        // #130: a Hermes gateway turn given up here may still run; the adapter has already held it as an unconfirmed
        // stop. Then "try again" is wrong: the next compaction or message is refused until the user confirms.
        const stopHeld = Boolean(runtime?.pendingCancellation?.(sessionId))
        throw compactError(
          `压缩超时：引擎在 compactMs=${target.compactMs ?? '?'} ms 内没有完成（耗时 ${durationMs} ms），${stopHeld
            ? '该回合已转为未确认停止；请先在话题中「确认已停止」，确认前不会再压缩或发送'
            : '未更新上下文用量，请稍后重试'}`,
          { code: 'COMPACT_TIMEOUT', status: 504, durationMs, stopUnconfirmed: stopHeld },
        )
      }
      if (/ACP session not created/i.test(msg)) {
        throw compactError('无法压缩：引擎会话不在本进程中（内核重启后尚未恢复），先给总管发一条消息唤醒会话再压缩', { code: 'COMPACT_NO_SESSION', status: 409 })
      }
      throw compactError(`压缩失败：${msg}`, { code: 'COMPACT_FAILED', status: 502, durationMs })
    } finally {
      try { off?.() } catch {}
      compactingSessions.delete(sessionId)
    }
    const durationMs = clock() - startedAt
    if (result?.unsupported) {
      emit('core.topic.compact.failed', { topicId, sessionId, durationMs, error: String(result.reason || '') })
      throw compactError(`无法压缩：${result.reason || '引擎不支持压缩'}`, { code: 'COMPACT_UNSUPPORTED', status: 409, reason: String(result.reason || '') })
    }
    const stopReason = String(result?.stopReason || '')
    if (stopReason && stopReason !== 'end_turn') {
      const cancelled = stopReason === 'cancelled'
      const error = `压缩${cancelled ? '已取消' : '未完成'}（${stopReason}）`
      emit('core.topic.compact.failed', { topicId, sessionId, durationMs, error, stopReason })
      throw compactError(error, { code: 'COMPACT_FAILED', status: cancelled ? 409 : 502, durationMs, stopReason })
    }

    // Persist what is now known. A fresh usage_update during the compaction turn replaces the reading; without
    // one the pre-compaction reading is stale, so it is dropped (unknown) instead of being shown as current.
    const current = db.getTopic(topicId) || topic
    const prevMs = current.modelState && typeof current.modelState === 'object' ? current.modelState : {}
    const { contextUsed: _u, contextUsedSource: _s, contextUpdatedAt: _t, ...restMs } = prevMs
    const nextMs = {
      ...restMs,
      ...(reported
        ? {
            contextUsed: reported.contextUsed,
            contextUsedSource: 'usage_update',
            contextUpdatedAt: clock(),
            ...(parseContextWindow(prevMs.contextWindow) === null && reported.contextSize ? { contextWindow: reported.contextSize } : {}),
          }
        : {}),
      lastCompaction: {
        at: clock(),
        durationMs,
        command: String(result?.command || ''),
        stopReason,
        before: { contextUsed: before.contextUsed, percent: before.percent },
        afterReported: Boolean(reported),
      },
    }
    db.updateTopic(topicId, { modelState: nextMs })
    const after = { ...topicContextFigures(nextMs), reported: Boolean(reported) }
    const fmtPct = f => (f.percent === null || f.percent === undefined ? '未知' : `${f.percent}%`)
    db.appendTopicMessage(topicId, {
      role: 'system',
      content: `上下文已${auto ? '自动' : '手动'}压缩（${result?.command || 'compact'}，耗时 ${(durationMs / 1000).toFixed(1)}s）：占用 ${fmtPct(before)} → ${reported ? fmtPct(after) : '引擎未回报（下一轮对话后更新）'}`,
      meta: { kind: 'context.compacted', durationMs, before, after, ...(auto ? { auto: true } : {}) },
    })
    emit('core.topic.compact.completed', { topicId, sessionId, durationMs, before, after })
    return {
      ok: true,
      ...capability,
      compacting: false,
      command: String(result?.command || ''),
      stopReason,
      durationMs,
      before,
      after,
      state: getStateSnapshot(),
    }
  }

  // ── Opt-in automatic compaction of a Chief topic (autoCompact) ─────────────────────────────────────────────────
  // A fallback behind the engine's own compression. When a Chief turn completes with an empty queue and the topic's
  // context occupancy is >= settings.contextWarnPercent, compactTopicSession runs in the background. One attempt per
  // engine session per autoCompactCooldownMs (default 10 min), whatever the outcome, so a compaction that fails or
  // leaves the figure above the threshold cannot loop. Below the threshold nothing is emitted or logged.
  const autoCompactAttempts = new Map() // engine sessionId -> clock() of the last automatic attempt

  function autoCompactTopic(topicId, runId) {
    if (!autoCompact || shuttingDown) return null
    try {
      const topic = db.getTopic(topicId)
      const sessionId = String(topic?.sessionId || '')
      if (!topic || topic.archived || !sessionId) return null
      // status 'warn' is evaluateContextThreshold's exact integer comparison (used * 100 >= window * threshold).
      const figures = topicContextFigures(topic.modelState)
      if (figures.status !== 'warn') return null
      const base = { topicId, sessionId, percent: figures.percent, thresholdPercent: figures.thresholdPercent }
      const skip = (reason, extra = {}) => {
        emit('core.topic.auto_compact.skipped', { ...base, reason, ...extra })
        log?.info?.(`[core] topic auto-compact skipped (${reason})`, { ...base, ...extra })
        return { skipped: reason }
      }
      if (topic.running || activeTopicRuns.has(topicId) || stoppingTopics.has(topicId) || runtime?.isRunning?.(sessionId)) return skip('busy')
      if (topicStopPending(topic)) return skip('stop-pending')
      if (db.listTopicQueue(topicId).length) return skip('queued')
      if (compactingSessions.has(sessionId)) return skip('compacting')
      const now = clock()
      const last = autoCompactAttempts.get(sessionId)
      if (last !== undefined && now - last < autoCompactCooldownMs) return skip('cooldown', { retryInMs: autoCompactCooldownMs - (now - last) })
      autoCompactAttempts.set(sessionId, now)
      for (const [sid, at] of autoCompactAttempts) if (now - at >= autoCompactCooldownMs) autoCompactAttempts.delete(sid)
      const target = topicCompactionTarget(topic)
      if (!target.supported) return skip('unsupported', { detail: target.reason })
      emit('core.topic.auto_compact.triggered', { ...base, engine: target.engine, cooldownMs: autoCompactCooldownMs })
      log?.info?.('[core] topic auto-compact triggered', { ...base, engine: target.engine })
      const promise = compactTopicSession({ topicId }, { auto: true }).then(
        res => {
          emit('core.topic.auto_compact.completed', { ...base, durationMs: res?.durationMs, after: res?.after?.percent ?? null })
          return res
        },
        err => {
          const error = String(err?.message || err).slice(0, 300)
          // Link the diagnostic to the completed turn without recording a failed turn on the topic.
          emit('core.topic.auto_compact.failed', { ...base, runId, code: err?.code || '', error, retryInMs: autoCompactCooldownMs })
          log?.warn?.('[core] topic auto-compact failed', { ...base, code: err?.code || '', error })
          return null
        },
      )
      return { triggered: true, promise }
    } catch (err) {
      log?.warn?.('[core] topic auto-compact check failed', { topicId, error: String(err?.message || err) })
      return null
    }
  }

  // ── #68: switch the model of one Chief topic from the composer capsule ────────────────────────────────────────
  // The choice is limited to the Chief agent's own modelConfigs (the agent row is never written, so other topics and
  // the agent's defaults stay as they were). It only moves topic.activeConfigId, which launchTopicTurn already reads
  // as the preferred config of the next turn; a run in flight keeps its own per-run config (session-runtime keeps a
  // runId → modelConfig override), so a mid-run switch is "next turn" by construction and is reported as such.
  // A cooldown on the chosen config is cleared, otherwise pickStartConfig would skip the user's choice.
  function topicModelOptions(chief) {
    const configs = normalizeModelConfigs(chief?.modelConfigs, chief || {})
    return configs.map((c, i) => ({
      id: c.id,
      label: formatConfigLabel(c, i),
      harness: c.harness,
      model: c.model,
      effort: c.effort,
    }))
  }

  function describeTopicModelOptions(options) {
    return options.map(o => `${o.id}=${o.harness}/${o.model || '默认'} · effort ${formatEffortLabel(o.effort)}`).join('；')
  }

  function setTopicModel(input = {}) {
    const topicId = String(input?.topicId || '').trim()
    if (!topicId) throw makeRpcError('set-topic-model: topicId is required', ERROR_CODES.RPC_BAD_INPUT, 400)
    const topic = db.getTopic(topicId)
    if (!topic) throw makeRpcError(`Topic not found: ${topicId}`, ERROR_CODES.RPC_BAD_INPUT, 404)
    const chief = pickAgentByRole(topic.chiefAgentId || db.getSettings().chiefAgentId, 'chief')
    if (!chief) throw makeRpcError('set-topic-model: 没有可用的总管 Agent', ERROR_CODES.RPC_BAD_INPUT, 409)
    const configs = normalizeModelConfigs(chief.modelConfigs, chief)
    const options = topicModelOptions(chief)
    const reject = message => Object.assign(
      makeRpcError(`${message}。可选配置：${describeTopicModelOptions(options)}`, ERROR_CODES.RPC_BAD_INPUT, 400),
      { available: options },
    )

    const configId = String(input?.configId || '').trim()
    const fromCatalog = input?.source === 'catalog'
    let index = -1
    let directConfig = null
    if (configId) {
      index = configs.findIndex(c => c.id === configId)
      if (index < 0) throw reject(`set-topic-model: 配置 ${configId} 不在总管「${chief.name || chief.id}」的模型配置里`)
    } else if (fromCatalog) {
      const rawHarness = String(input.harness || '').trim()
      const model = String(input.model || '').trim()
      const effort = effortValue(input.effort)
      if (!rawHarness || !model || model.length > 200) {
        throw makeRpcError('set-topic-model: 目录直选需要有效的 harness 与 model', ERROR_CODES.RPC_BAD_INPUT, 400)
      }
      const matchedManifest = registry?.get?.(rawHarness) || registry?.byEngine?.(rawHarness) || null
      if (registry && !matchedManifest) {
        throw makeRpcError(`set-topic-model: 未注册的引擎 ${rawHarness}`, ERROR_CODES.RPC_BAD_INPUT, 400)
      }
      const resolvedHarness = matchedManifest ? matchedManifest.id : rawHarness
      index = configs.findIndex(c => c.harness === resolvedHarness && c.model === model && effortValue(c.effort) === effort)
      // #132 Only the catalog's own provider field: a colon in the id may belong to the model (`demo:7b`); the adapter
      // resolves a provider-less id against what the engine advertises.
      const rawProvider = String(input.provider || '').trim()
      const provider = model.startsWith('[') || (rawProvider && model.toLowerCase().startsWith(`${rawProvider.toLowerCase()}/`)) ? '' : rawProvider
      if (index < 0) {
        directConfig = {
          id: `catalog:${resolvedHarness}:${model}${effort ? `:${effort}` : ''}`,
          label: '',
          harness: resolvedHarness,
          authMode: chief.authMode || 'native',
          ...(resolvedHarness === 'hermes-acp' && chief.profile ? { profile: String(chief.profile).trim() } : {}),
          provider,
          model,
          effort,
        }
      }
    } else if (input?.harness || input?.model) {
      const harness = String(input.harness || '').trim()
      const model = String(input.model || '').trim()
      const hasEffort = input.effort !== undefined && input.effort !== null
      const effort = effortValue(input.effort)
      index = configs.findIndex(c => (!harness || c.harness === harness)
        && (!model || c.model === model)
        && (!hasEffort || effortValue(c.effort) === effort))
      if (index < 0) {
        throw reject(`set-topic-model: 总管「${chief.name || chief.id}」没有 ${harness || '任意引擎'} / ${model || '任意模型'}${hasEffort ? ` / effort ${formatEffortLabel(effort)}` : ''} 这条配置（只能在已有配置里选，不会新建）`)
      }
    } else {
      throw reject('set-topic-model: 需要 configId，或 { harness, model, effort }')
    }

    const config = directConfig || configs[index]
    const prevDirect = resolveTopicDirectConfig(topic)
    // Same rule as failover.resolveActiveConfig: an unknown / empty activeConfigId means the first config.
    const prevIndex = prevDirect ? -1 : Math.max(0, configs.findIndex(c => c.id === topic.activeConfigId))
    const prevPick = prevDirect ? { config: prevDirect, index: -1 } : { config: configs[prevIndex], index: prevIndex }
    const prevLabel = formatConfigLabel(prevPick.config, prevPick.index)
    const nextLabel = formatConfigLabel(config, index)
    const running = !activeTopicRuns.get(topicId)?.executor && Boolean(topic.running || activeTopicRuns.has(topicId) || (topic.sessionId && runtime?.isRunning?.(topic.sessionId)))
    const sameConfig = prevPick.config?.id === config.id

    const beforeCooldowns = db.listCooldownsForAgent(chief.id).filter(cd => cd.configId === config.id).length
    if (beforeCooldowns > 0) db.clearConfigCooldowns(chief.id, config.id)

    // A live session of the same engine & Hermes profile gets the config preset for its next turn; a different
    // engine or Hermes profile means the next turn opens a fresh session, so nothing to preset on the old session.
    const sessionId = String(topic.sessionId || '')
    const session = sessionId && typeof runtime?.getSession === 'function' ? runtime.getSession(sessionId) : null
    const nextEngine = resolveRuntimeEngine(config.harness)
    const sameEngine = Boolean(session && session.agent === nextEngine)
    const sameProfile = sameEngine && sameSessionProfile(runtime, sessionId, nextEngine, config)
    if (sameProfile && !sameConfig) runtime.setSessionModelConfig?.(sessionId, config)
    const freshSessionNext = Boolean(sessionId && session && (!sameEngine || !sameProfile))

    const selection = {
      configId: config.id,
      label: nextLabel,
      by: 'user',
      at: clock(),
      previousConfigId: prevPick.config?.id || '',
      ...(directConfig ? { directConfig } : {}),
    }
    const prevMs = topic.modelState && typeof topic.modelState === 'object' ? topic.modelState : null
    // Idle: modelState moves to the chosen config right away (selectedModelState). Running: the in-flight run's
    // state stays truthful and the choice rides along as `pendingSelection`; settleTopicModelSelection promotes it
    // when that run reaches any end state. Re-picking the current config changes nothing.
    if (!sameConfig) {
      // Picking the in-flight run's own config back while running just cancels the pending choice.
      const { pendingSelection: _pending, ...prevRest } = prevMs || {}
      const modelState = running
        ? (prevMs?.configId === config.id ? prevRest : { ...prevRest, pendingSelection: selection })
        : selectedModelState(config, prevMs, selection)
      db.updateTopic(topicId, { activeConfigId: config.id, modelState })
    }

    if (!sameConfig) {
      const when = running ? '（本轮运行不受影响，下一轮生效）' : '（下一条消息生效）'
      const extra = freshSessionNext
        ? (sameEngine
            ? '；Hermes profile 不同，下一轮会新开引擎会话，之前的对话上下文不会带过去'
            : '；引擎不同，下一轮会新开引擎会话，之前的对话上下文不会带过去')
        : ''
      const msg = db.appendTopicMessage(topicId, {
        role: 'system',
        content: `用户切换模型：${prevLabel} → ${nextLabel}${when}${extra}`,
        meta: { kind: 'model.switched', from: prevPick.config?.id || '', to: config.id, running, freshSessionNext, clearedCooldowns: beforeCooldowns },
      })
      emit('core.topic.message', { topicId, message: msg })
    }
    emit('core.topic.model.selected', { topicId, configId: config.id, previousConfigId: prevPick.config?.id || '', running })
    return {
      ok: true,
      topicId,
      configId: config.id,
      previousConfigId: prevPick.config?.id || '',
      changed: !sameConfig,
      running,
      appliesTo: 'next-turn',
      freshSessionNext,
      sessionPreset: sameProfile && !sameConfig,
      clearedCooldowns: beforeCooldowns,
      options,
      topic: db.getTopic(topicId),
      state: getStateSnapshot(),
    }
  }

  // modelState of a config the user picked but no turn has run with yet. configId / requested* / actualModelId all
  // name that config so activeConfigId, modelState.configId and the model fields never disagree; actualModelSource
  // says the actual id is the selection, not an engine report (applied=false). The next turn's chat.model.applied
  // overwrites it with what the engine really runs.
  function selectedModelState(config, prevMs, selection) {
    const base = initialModelState(config)
    return {
      ...base,
      actualModelId: base.requestedModel,
      actualModelSource: 'user-selection',
      ...(prevMs?.sessionId ? { sessionId: prevMs.sessionId } : {}),
      userSelection: selection,
    }
  }

  // Every end state of a Chief run (completed / failed / stopped by the engine, stopTopicRun, boot reconciliation)
  // writes its `running: false` patch through here, so a choice made while the run was in flight is promoted in the
  // same write: modelState moves to the pending config, pendingSelection is gone, one timeline line says so.
  // A pending choice that no longer matches activeConfigId (overtaken by another write) is dropped, not promoted.
  function settleTopicModelSelection(topicId, patch, eventsToEmit = null) {
    const topic = db.getTopic(topicId)
    const ms = topic?.modelState && typeof topic.modelState === 'object' ? topic.modelState : null
    const pending = ms?.pendingSelection
    if (!topic || !pending) return db.updateTopic(topicId, patch)
    const { pendingSelection: _drop, ...rest } = ms
    const chief = pickAgentByRole(topic.chiefAgentId || db.getSettings().chiefAgentId, 'chief')
    const configs = chief ? normalizeModelConfigs(chief.modelConfigs, chief) : []
    const index = configs.findIndex(c => c.id === pending.configId)
    const pendingDirect = pending.directConfig && typeof pending.directConfig === 'object' ? pending.directConfig : null
    if ((index < 0 && !pendingDirect) || pending.configId !== topic.activeConfigId || pending.configId === ms.configId) {
      return db.updateTopic(topicId, { ...patch, modelState: rest })
    }
    const config = pendingDirect || configs[index]
    const fromIndex = configs.findIndex(c => c.id === ms.configId)
    const fromLabel = fromIndex >= 0 ? formatConfigLabel(configs[fromIndex], fromIndex) : (ms.requestedModel || ms.configId || '上一轮配置')
    const toLabel = formatConfigLabel(config, index)
    const updated = db.updateTopic(topicId, { ...patch, activeConfigId: config.id, modelState: selectedModelState(config, ms, pending) })
    const msg = db.appendTopicMessage(topicId, {
      role: 'system',
      content: `模型切换已生效：${fromLabel} → ${toLabel}（本轮已结束，下一条消息使用新模型）`,
      meta: { kind: 'model.switch.applied', from: ms.configId || '', to: config.id, selectedAt: pending.at || 0 },
    })
    if (eventsToEmit) {
      eventsToEmit.push({ type: 'core.topic.message', payload: { topicId, message: msg } })
      eventsToEmit.push({ type: 'core.topic.model.selected', payload: { topicId, configId: config.id, previousConfigId: ms.configId || '', running: false, settled: true } })
    } else {
      emit('core.topic.message', { topicId, message: msg })
      emit('core.topic.model.selected', { topicId, configId: config.id, previousConfigId: ms.configId || '', running: false, settled: true })
    }
    return updated
  }

  // #235 Controlled progress write for the active builder card: lightweight targeted update + SSE broadcast.
  function updateTodoProgress({ todoId, progress } = {}) {
    const id = String(todoId ?? '').trim()
    if (!id) throw Object.assign(new Error('todoId 不能为空'), { status: 400 })
    const cur = db.getTodo(id)
    if (!cur) throw Object.assign(new Error(`Todo not found: ${id}`), { status: 404 })
    if (cur.phase !== 'building') {
      throw Object.assign(new Error(`当前任务卡处于 ${cur.phase} 阶段，仅在 building 执行中允许更新进展`), { status: 409 })
    }
    const norm = normalizeTodoProgress(progress, MAX_TODO_PROGRESS_CHARS)
    if (!norm.ok) throw Object.assign(new Error(norm.error), { status: 400 })
    const at = clock()
    const updated = db.setTodoProgress(id, { progress: norm.progress, progressUpdatedAt: at })
    if (!updated) throw Object.assign(new Error(`Todo not found: ${id}`), { status: 404 })
    emit('core.todo.progress', {
      todoId: updated.id,
      number: updated.number,
      progress: updated.progress,
      progressUpdatedAt: updated.progressUpdatedAt,
      updatedAt: updated.updatedAt,
    })
    return {
      todoId: updated.id,
      number: updated.number,
      progress: updated.progress,
      progressUpdatedAt: updated.progressUpdatedAt,
      truncated: norm.truncated,
      originalChars: norm.originalChars,
      maxChars: norm.maxChars,
      redacted: norm.redacted,
    }
  }

  // Bind a topic to a project, or unbind it with projectId ''. Both IDs are checked before anything is written; an
  // unchanged binding is a no-op (no write, no event), a real change is pushed as core.topic.updated so open clients
  // refresh the topic's project right away.
  function setTopicProject({ topicId, projectId } = {}) {
    const id = String(topicId ?? '').trim()
    if (!id) throw Object.assign(new Error('topicId 不能为空'), { status: 400 })
    if (projectId === undefined || projectId === null) {
      throw Object.assign(new Error('projectId 必须显式传入（传空串表示解除项目归属）'), { status: 400 })
    }
    const current = db.getTopic(id)
    if (!current) throw Object.assign(new Error(`Topic not found: ${id}`), { status: 404 })
    const nextProjectId = String(projectId).trim()
    const project = nextProjectId ? db.getProject(nextProjectId) : null
    if (nextProjectId && !project) throw Object.assign(new Error(`Project not found: ${nextProjectId}`), { status: 404 })
    const previousProjectId = String(current.projectId || '')
    const changed = previousProjectId !== nextProjectId
    const topic = changed ? db.updateTopic(id, { projectId: nextProjectId }) : current
    if (changed) emit('core.topic.updated', { topicId: id, projectId: nextProjectId, previousProjectId })
    return { topic, project, changed, previousProjectId }
  }

  const orchestrator = {
    mcpServerName: MCP_SERVER_NAME,
    dataDir: resolve(dataDir),
    db,
    sessionContext: sid => runtime?.getSessionContext?.(sid),
    isRetiredCardSession: sid => retiredCardSessions.has(String(sid || '').trim()),
    tools: new Map(),
    getSystemConfig,
    setNotificationOrigin: notifications.setOrigin,
    configureChief,
    inspectProjectRepo,
    importGithubProject,
    sendTopicMessage,
    stopTopicRun,
    resumeTopicQueue,
    clearTopicQueue,
    drainTopicQueue,
    flushPendingTopicOutbox,
    flushPendingTodoOutbox,
    flushPendingOutbox,
    getTopicRunStatus,
    getTodoRunStatus,
    createTodo,
    updateTodoProgress,
    deleteTodoSafely,
    approveDeploy,
    startBuild,
    drainTodoQueue,
    runIndependentReview,
    mergeBuild,
    retryMerge,
    askUser,
    confirmPlan,
    answerQuestion,
    listCards,
    getCard,
    createCard,
    resolveCard,
    putAsideCard,
    reopenCard,
    declineCard,
    critiqueCard,
    syncTodoDeliveryCard,
    syncTodoPlanCard,
    createAutoMergedSummaryCard,
    getDeliverySnapshot,
    requestChanges,
    messageTodo,
    cancelBuild,
    confirmStopped,
    confirmTopicStopped,
    confirmMaintenanceStopped,
    probeHarness,
    deleteTopicSafely,
    setTopicProject,
    deleteProjectSafely,
    completeTodo,
    closeTodo,
    reopenTodo,
    refreshTodoDiff,
    getTodoDetail,
    getTodoConversation,
    annotateTodosForListing,
    getAgentLoadStats,
    assertAdhocAgentUnchanged,
    validateChiefReviewerDispatch,
    validateChiefProjectAgents,
    tidyMemories,
    saveSchedule,
    triggerSchedule,
    tickSchedules,
    tickWatchdog,
    tickQuotaGate,
    tickAutonomy,
    getAutonomy,
    saveAutonomy,
    resumeQuotaPause,
    releaseAgentCooldown,
    emit,
    collectTeamSkills,
    getStateSnapshot,
    tickMaintenance,
    runTopicAutoArchive,
    runHygieneSweep: opts => hygieneService.sweep(opts),
    flushCardHygiene: () => hygieneService.flushCards(),
    getDiagnostics,
    getModelCatalog,
    // #133 The selected Hermes profile { home, name } (null = unknown), e.g. for local quota-source detection.
    hermesProfile: () => discovery.hermesProfile(),
    dispatchRpc,
    handleRuntimeEvent,
    workspaceDir,
    materializeMarkdown,
    beginShutdown,
    dispose,
  }

  const tools = registerNativeMcpTools(orchestrator, orchestrator.tools)
  // #52: exactly once per orchestrator instance, synchronously before any watchdog/schedule tick can fire.
  // Deliberately not exposed as a callable: re-running it inside a live process would fail cards that are running.
  orchestrator.startupRecovery = runStartupRecovery()
  // #150: one hygiene sweep after start-up reconciliation (delayed, skipped within an hour of the previous sweep).
  void orchestrator.startupRecovery.then(scheduleStartupHygiene, scheduleStartupHygiene)
  const unsubscribeCatalogs = []
  const registeredManifests = typeof registry?.list === 'function' ? registry.list() : []
  if (registeredManifests.length) {
    for (const m of registeredManifests) {
      const engine = m._meta?.['infinite-code']?.engine || stripAcpSuffix(m.id)
      const adp = adapterForEngine(engine)
      if (!adp) continue
      if (typeof adp.onFollow === 'function') {
        // #229 The adapter moved to another local installation, or its preflight / draining state changed: the rows
        // show it at once, and the catalog of the replaced installation is read again (not after the reprobe interval).
        let switches = adp.followStatus?.().switches || 0
        unsubscribeCatalogs.push(adp.onFollow(status => {
          if (shuttingDown) return
          const moved = (status?.switches || 0) !== switches
          switches = status?.switches || 0
          if (moved && harnessAutoProbe && adapters) void Promise.resolve(discovery.refreshOne(m.id, { revalidate: true })).catch(() => {})
          try { emit('core.harnesses.updated', { harnessId: m.id, harnesses: listAvailableHarnesses() }) } catch {}
        }))
      }
      if (adp.onHermesCatalog) {
        unsubscribeCatalogs.push(adp.onHermesCatalog(report => {
          discovery.recordExternalModels(m.id, engine, report.models, report)
        }))
      } else if (adp.onCatalog) {
        const authoritative = discoveryStrategy(m) === 'acp-options'
        if (m.id === 'dsh-acp' && typeof adp.setCatalogReprobe === 'function') {
          adp.setCatalogReprobe(async () => {
            const entry = await discovery.refreshOne(m.id, { force: true, revalidate: true })
            return entry ? {
              models: entry.models || [],
              authFingerprint: entry.authFingerprint || '',
              stage: entry.stage || '',
              localProviders: entry.localProviders || [],
              configFailed: Boolean(entry.configFailed),
            } : null
          })
          unsubscribeCatalogs.push(() => adp.setCatalogReprobe?.(null))
        }
        unsubscribeCatalogs.push(adp.onCatalog(report => {
          const prev = discovery.getEntry(m.id)
          const staleDsh = Boolean(
            m.id === 'dsh-acp' && report.authFingerprint && prev?.authFingerprint
            && report.authFingerprint !== prev.authFingerprint
            && (prev.localIds?.length || prev.localProviders?.length)
          )
          const recRes = discovery.recordExternalModels(m.id, engine, report.models, {
            authoritative: authoritative && report.authoritative !== false,
            ...(report.authFingerprint ? { authFingerprint: report.authFingerprint } : {}),
            emitChange: true,
          })
          if (staleDsh || recRes?.stale) markAdapterCatalogSuperseded(m.id)
          else supersededAdapterCatalog.delete(m.id)
        }))
      }
    }
  } else {
    const unsubHermes = adapterForEngine('hermes')?.onHermesCatalog?.(report => {
      discovery.recordExternalModels('hermes-acp', 'hermes', report.models, report)
    })
    if (unsubHermes) unsubscribeCatalogs.push(unsubHermes)
  }
  discovery.start()
  return orchestrator
}
