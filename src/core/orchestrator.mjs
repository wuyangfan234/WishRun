// Core multi-agent orchestration engine for infinite-code (zero Studio coupling).
// Drives serial topic conversations, concurrent-capped isolated Git worktree builds,
// deterministic test gates, cross-engine independent reviews, branch merges,
// model failover with cooldowns, wall-clock schedules, retention cleanup, and workbench RPCs.
import { assertAgent, assertTask, migrationState, recordCatalogChoice, saveReleasedAgent } from './migration/safety.mjs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { resolveAttachmentFilePath } from '../attachments.mjs'; import { isSensitiveLocalPath, materializeLocalImagesInMarkdown } from '../local-files.mjs'
import { ERROR_CODES } from '../shared/errors.mjs'
import { deliverableBaseDir } from '../shared/local-file-kinds.mjs'
import {
  evaluateContextThreshold,
  parseContextUsed,
  parseContextWindow,
  resolveModelContextWindow,
} from '../shared/context-window.mjs'
import { classifyHarnessFailure, extractProviderErrorExcerpt } from '../shared/failure-classifier.mjs'
import { DEFAULT_FIRST_RESPONSE_TIMEOUT_MS, DEFAULT_TEST_GATE_TIMEOUT_SEC, RUN_TIMEOUT_MS, clampTestGateTimeoutSec } from '../shared/limits.mjs'
import { collectMetaWakeIds, createTopicQueue } from './topic-queue.mjs'
import { buildReplyLengthMeta } from '../shared/reply-length.mjs'; import { createRunLogTap } from './run-log-tap.mjs' // #55
import { effortValue, formatEffortLabel } from '../shared/reasoning-effort.mjs'
import { normalizeSpeedMode } from '../shared/speed-mode.mjs'
import { isReadOnlySession, normalizeModelTarget } from '../harness/acp/adapter.mjs'
import { diffProcessTreeActivity, listProcesses, selectSessionToolProcesses } from '../harness/process-tree.mjs'
import { detectHarnessInstall, harnessStatus, clearHarnessVersionCache } from '../harness/status.mjs'
import { createInstallDetections } from '../harness/install-detections.mjs'
import { createHarnessUpdateService } from '../harness/update-service.mjs'
import { cliCompanionVersionTarget, cliVersionTarget, refreshCliVersions, requestCliVersion } from '../harness/cli-version.mjs'
import { createHarnessDiscoveryService, dedupeModels, discoveryStrategy, normalizeDiscoveredModel, probeDirectory } from '../harness/model-discovery.mjs'
import { UNCONFIRMED_STOP_HINT, applyModelConfig, unconfirmedStopText } from '../session-runtime.mjs'
import { resolveMemoryHomeBudget } from '../shared/memory-budget.mjs'
import { DEFAULT_STALL_TOOL_MAX_MS, DEFAULT_STALL_TOOL_NO_PROGRESS_MS, migrationWorkspace, openCoreDb } from './db.mjs'
import {
  CARD_KINDS,
  CARD_STATUSES,
  MAX_ACKNOWLEDGE_CARDS,
  buildAutoDeliveryCardSpec,
  buildCompatQuestionFromCard,
  buildPlanCritiquePrompt,
  cardAlreadyClosedError,
  cardDecisionPendingError,
  cardForbiddenError,
  cardGatePendingError,
  cardNotFoundError,
  cardSchemaError,
  cardStaleOfferError,
  isExtendedDecisionCard,
  mergeAutoVisualEvidence,
  normalizeCardEvidence,
  normalizeCardInput,
  resolveDeliveryGate,
  resolveUserGate,
  validateDecisionResolution,
} from './cards.mjs'
import { createWebhookNotifier } from './webhook-notify.mjs'
import { DEFAULT_LOG_ROTATE_BYTES } from './log-retention.mjs'
import { compactHygieneReport, createHygieneService } from './hygiene.mjs'
import { createIdleSessions } from './idle-sessions.mjs'
import { createHostPressureGuard, createMemoryHold } from './host-pressure.mjs'
import { createTestAdmission, gateWaitText, resolveTestScope } from './test-admission.mjs'
import {
  MAX_CHARTER_CHARS,
  MAX_CLONE_ROOT_CHARS,
  MAX_LAST_ERROR_CHARS,
  MAX_TAGS,
  MAX_TODO_PROGRESS_CHARS,
  assertMaxLength,
  clampTags,
  clampText,
  todoCardStub,
} from './diff-budget.mjs'
import {
  QUOTA_COOLDOWN_CATEGORY,
  agentCooldownMs,
  classifyModelFailure,
  createWrappedFailureProber,
  crossFamilyReviewEnabled,
  describeStartPick,
  detectModelFamily,
  formatConfigLabel,
  formatShanghaiTime,
  normalizeModelConfigs,
  pickStartConfig,
  evaluateConfigQuota,
  quotaGateStatus,
  matchQuotaProvidersForAgent,
  quotaExhaustionFromProviders,
  mergeTriedConfigIds,
  selectNextFallbackConfig,
} from './failover.mjs'
import { GATE_PROGRESS_FIELDS, runDeterministicTestGate } from './gate-runner.mjs'
import {
  affectedRunMissing, failedMergeGate, gateScope, judgeHumanGates, lastMergeMark, mergeEligibility, mergeTicket,
  NON_FULL_COMMAND_MESSAGE, needsTestScripts, parseTestScripts, pendingMergeFailure, planFailedFilesRerun, proveFullRun,
  proveMergedRerun, readTestScripts, selectAffectedTests, selectionScale, stampGateScope, testCommandDigest,
} from './two-stage-gate.mjs'
import {
  bootstrapWorktreeDependencies,
  buildMergeCandidate,
  captureWorktreeSnapshot,
  cloneGithubRepo,
  commitWorktreeChanges,
  compactBaseBranchDrift,
  ensureWorktree,
  hasRunManifest,
  inspectBaseBranchDrift,
  inspectIncrementalReviewHandoff,
  inspectRepo,
  listProjectBranches,
  listProjectCommits,
  listProjectTree,
  mergeWorktreeBranches,
  parseGithubRepoInput,
  readBranchTip,
  readProjectCommitDiff,
  readProjectFile,
  readReviewBinding,
  readTreePackageJson,
  removeWorktree,
  searchProjectFiles,
  sweepMergeCandidates,
} from './git-engine.mjs'
import { registerNativeMcpTools } from './mcp-tools.mjs'
import { injectionDiagnostics } from './injection-diagnostics.mjs'
import { memoryTaskContext } from './memory-fts.mjs'
import { knowledgeReadScopes } from './knowledge-scope.mjs'
import {
  REWORK_STREAK_THRESHOLD,
  buildAutomatedWakePrompt,
  buildChiefCarryPack,
  buildChiefInstructions,
  buildChiefRulesUpdateNotice,
  buildDocumentDeltaNotice,
  buildMemoryDeltaNotice,
  buildReplyDisciplineReminder,
  buildAgentTodosPromptBlock,
  buildFollowUpPrompt,
  buildReviewPrompt,
  buildWorkerPrompt,
  computeChiefInstructionsKey,
  followUpSessionContext,
  formatReviewSummaryTruncationNote,
} from './prompts.mjs'
import {
  buildKnownDocumentMap,
  computeDocumentDelta,
} from './document-index.mjs'
import {
  buildKnownMemoryMap,
  computeMemoryDelta,
  formatActiveWorkSnapshot,
  agentTodosProgressLine,
  normalizeAgentTodos,
  normalizeTodoProgress,
} from './memory-ops.mjs'
import { createMemoryTidy } from './memory-tidy.mjs'
import { createMemoryProposals } from './memory-proposals.mjs'
import { scanMemories, scopeExists, tidyDomain } from './memory-tidy-scope.mjs'
import {
  automaticQuotaProviders, DEFAULT_QUOTA_PROVIDERS,
  mergeQuotaProbeResult,
  probeAllQuotaProviders,
  probeSingleQuotaProvider,
  summarizeLocalTokenUsage,
} from './quota-engine.mjs'
import { createScheduleService } from './schedule-service.mjs'
import { createExternalWaits, createGithubCiReader } from './external-waits.mjs'
import {
  listWorktreeSkills, collectSelfServeContext, createSkillLibrary,
  skillsChangedBetween,
} from './skill-ledger.mjs'
import { canTransition, isActivePhase, isTerminalPhase, transitionPhase } from './state-machine.mjs'
import {
  isCodeKind,
  isDeployKind,
  isTextDeliverableKind,
  normalizeTodoKind,
} from './text-deliverable.mjs'
import {
  captureWorkspaceDelivery,
  captureWorkspaceManifest,
  ensureTopicWorkspace,
  topicWorkspace,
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
import { createCardViews } from './card-views.mjs'
import { createCardWriters } from './card-writers.mjs'
import { createStateViews } from './state-views.mjs'
import { createSystemViews } from './system-views.mjs'
import { createOutboxHelpers, isSqliteLockError } from './outbox-helpers.mjs'
import { MERGE_PLACE_RE, createMergeQueue, leftQueueError } from './merge-queue.mjs'
import { createMergeTrain, mergeTrainMax } from './merge-train.mjs'
import { createMergeSettlement, mergedDetail, mergeReplayWake } from './merge-settlement.mjs'
import { codeBuildWake, createBuildSettlement, evaluateAutoReviewEligibility } from './build-settlement.mjs'
import { AUTO_FRESH_KIND, autoFreshDecision, overflowedInstructions } from './context-overflow.mjs'
import { changesRequestedNotice, createReviewSettlement, evaluateAutoReworkEligibility } from './review-settlement.mjs'
import { createRuntimeEventHandlers, findRunBySession, liveTerminalEvent, withProviderTail } from './runtime-events.mjs'
import { MAINTENANCE_KV, createAutonomyLoops, createDailyMaintenance } from './entry-loops.mjs'
import { createStartupRecovery } from './startup-recovery.mjs'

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
  coreDb,
  workspaceDir = process.cwd(),
  runtime = null,
  bridge = null,
  registry = null,
  adapters = null,
  defaultHarness = 'hermes-acp',
  emitEvent = () => {},
  doctorFn = null,
  faults = null,
  pulse = null,
  lastExit = null,
  log = console,
  schedulePollMs = 0,
  watchdogPollMs = 0,
  stallStopTimeoutMs = 5000,
  firstResponseTimeoutMs = undefined,
  probeToolActivity = null,
  hermesErrorLogPath = '',
  clock = () => Date.now(),
  notificationSleep,
  testGateTimeoutMs = undefined,
  testAdmission = createTestAdmission(),
  // #367: cards that may share one full test run before the merge. 1 = merge one by one; unset = the default.
  mergeTrainLimit = undefined,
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
  // #417 Engine sessions unused for this long are closed, and those of finished cards at once. 0 = neither (idle-sessions.mjs).
  acpIdleCloseMs = 0,
  // #426 Reads how short of memory the host is: async () => ({ level }). null = the guard is off (host-pressure.mjs).
  readHostPressure = null,
  hostPressureConfirmMs = undefined,
} = {}) {
  if (!dataDir) throw new Error('createOrchestrator: dataDir is required')
  const db = coreDb ?? openCoreDb({ dataDir, workspaceDir, defaultHarness, log })
  const migration = migrationState(db)
  if (migration) workspaceDir = migrationWorkspace(workspaceDir, migration.id)
  // Only the chief launch path can pass this through run(). HTTP options cannot supply a symbol.
  const catalogTopic = Symbol('catalogTopic')
  let preparingReplacement = false
  const holding = () => preparingReplacement || Boolean(migrationState(db)?.paused)
  if (migration?.paused) {
    startupRecovery = false
    drainOnStartup = false
    harnessAutoProbe = false
  }
  if (migration) runtime?.setMigrationGuard?.((row, config, options) => {
    if (!row.cwd) throw Object.assign(new Error('迁入的会话仅供查阅，请在原话题新开一轮。'), { status:409 })
    assertAgent(db, db.getAgent(row.agent_id), config, row.session_role === 'chief' ? options?.[catalogTopic] : '')
  })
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
        task: memoryTaskContext({ todo, topic: topic || execTopic }),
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
  const worktreesRoot = join(dataDir, 'worktrees', migration ? 'migration-' + migration.id : '')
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
    onPoll: () => {
      if (shuttingDown) return
      checkLocalInstalls()
      installDetections.revalidate({ force: true })
    },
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
              try { emitHarnesses(String(harnessId || '')) } catch {}
            }
          })
        }
      }
      try {
        emitHarnesses(String(harnessId || ''))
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
      reason: `引擎 ${manifest.name || manifest.id} 仍有任务在运行（${parts.join('、')}），请等待任务结束后再更新。`,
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
      try { emitHarnesses(String(harnessId || '')) } catch {}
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
  const mergeQueue = createMergeQueue({ publish: showMergePlace }) // #365 every merge into a main repository, one at a time
  let watchdogTickInFlight = false
  let watchdogTickAgain = false
  let quotaTickInFlight = false
  let quotaTickAgain = false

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

  // `affected`: the pre-review stage (#331). The affected subset runs when the project can select one, else the full
  // command. Without it the full command runs, which is what the merge asks for.
  async function runTrackedTestGate({ todoId, todoNumber = null, command, cwd, project = null, sessionId = '', runId = '', bindGitHead = false, baseDrift = null, affected = false, requireFull = false, depsFrom = '', riders = [], sources = [], rerun = null }) {
    const timeoutMs = resolveTestGateTimeoutMs(project)
    const ac = new AbortController()
    const onGlobalAbort = () => ac.abort()
    if (abortController.signal.aborted) ac.abort()
    else abortController.signal.addEventListener('abort', onGlobalAbort, { once: true })
    // #367 The other cards of a merge train are tested by this very run: stopping one of them stops it.
    for (const id of [todoId, ...riders]) activeGates.set(id, { ac, startedAt: clock(), timeoutMs, sessionId, runId })
    try {
      // #426 Before the time limit of the run begins. It counts as this card's gate already: a cancel ends the wait, and
      // its worktree may be on its way out by then.
      if (memoryGuard && String(command || '').trim()) {
        await memoryHold.beforeGate(todoId, ac.signal)
        if (ac.signal.aborted) return { cancelled: true }
      }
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
      const fullCommand = String(command || '').trim()
      const number = todoNumber ?? db.getTodo(todoId)?.number ?? null
      let cmdText = fullCommand
      let gateDrift = baseDrift?.available ? baseDrift : null
      if (bindGitHead && cmdText && !gateDrift) {
        const curTodo = db.getTodo(todoId)
        gateDrift = await readTodoBaseDrift(curTodo ? { ...curTodo, worktreePath: cwd || curTodo.worktreePath } : { worktreePath: cwd }, project)
      }
      if (ac.signal.aborted) return { cancelled: true }
      const compactDrift = compactBaseBranchDrift(gateDrift)
      let headSha = ''
      if (bindGitHead && cmdText) {
        const before = await readReviewBinding(cwd, { repoPath: project.repoPath, depsFrom })
        if (!before.headSha || !before.clean) throw new Error('测试门禁无法绑定工作树 HEAD，请检查工作树及未提交改动')
        headSha = before.headSha
      }
      let selection = null
      let manifest = null
      if (affected && headSha && !ac.signal.aborted) {
        selection = await selectAffectedTests({
          cwd, base: gateDrift?.mergeBaseSha || gateDrift?.diffBaseSha, timeoutMs, signal: ac.signal, todoId, todoNumber: number,
          onManifest: files => { manifest = files },
        })
      }
      if (ac.signal.aborted) return { cancelled: true }
      const scripts = headSha && needsTestScripts(fullCommand) ? readTestScripts(cwd) : null
      const projectScope = gateScope(fullCommand, null, scripts)
      const partial = headSha && projectScope === 'partial'
      // Stage 2 was judged on the Git tree. Check the actual checkout too, before starting the process.
      if (requireFull && partial) throw new Error(NON_FULL_COMMAND_MESSAGE)
      // The board shows the command that is running now; a subset that never ran is followed by the full command.
      const announce = (runCommand, scope) => {
        const act = sessionActivity.get(String(todoId))
        if (act && act.currentCommand !== clampText(runCommand, 120)) {
          act.currentCommand = clampText(runCommand, 120)
          emitLiveActivityThrottled(todoId, { force: true })
        }
        emit('core.todo.gate.started', {
          todoId,
          command: runCommand,
          timeoutMs,
          ...(headSha ? { scope } : {}),
          ...(compactDrift ? { baseDrift: compactDrift } : {}),
        })
      }
      const rerunTarget = rerun && Array.isArray(rerun.files) && rerun.files.length && rerun.baseManifest && rerun.command ? rerun : null
      if (selection?.command) cmdText = selection.command
      else if (rerunTarget) {
        cmdText = rerunTarget.command
        manifest = rerunTarget.files
      }
      const startGate = () => {
        const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000))
        const scopeSuffix = selection?.command
          ? ` | 受影响的测试 ${selectionScale(selection)}，合入前补跑全量`
          : rerunTarget
            ? ` | 仅原地重跑 ${rerunTarget.files.length} 个失败文件`
            : (selection ? ` | 受影响的测试无法单独运行（${selection.reason}），改跑${partial ? '项目测试命令' : '全量'}` : '')
              + (partial ? ' | testCommand 为选测/预览命令，不能作为全量门禁' : '')
        const driftSuffix = gateDrift?.notice ? ` | ${gateDrift.notice}` : ''
        db.appendTodoTimeline(todoId, `开始运行测试门禁（上限 ${timeoutSec}s）：${clampText(cmdText, 160)}${scopeSuffix}${driftSuffix}`)
        announce(cmdText, gateScope(fullCommand, selection, scripts))
      }
      const places = new Map()
      const showWait = wait => {
        for (const id of [todoId, ...riders]) {
          try {
            const previous = places.get(id)
            const tick = wait && Math.floor(wait.waitedMs / 5000)
            if (wait && previous?.tick === tick && previous.position === wait.position && previous.reason === wait.reason) continue
            const current = db.getTodo(id)?.progress
            if (current === undefined) continue
            if (!wait) {
              if (previous && current === previous.text) writeProgress(id, previous.saved)
              places.delete(id)
              continue
            }
            const text = gateWaitText(wait)
            const saved = previous && current === previous.text ? previous.saved : current
            writeProgress(id, text)
            places.set(id, { saved, text, tick, position: wait.position, reason: wait.reason })
          } catch (err) { log?.warn?.('[core] test queue progress unavailable', { todoId: id, error: String(err.message) }) }
        }
      }
      const verify = async () => {
        // A train's detached checkout can stay clean even after one of its reviewed branches moves.
        for (const source of sources) {
          if (ac.signal.aborted) return
          const now = await readReviewBinding(source.worktreePath, { repoPath: project.repoPath })
          if (!now.clean || now.headSha !== source.headSha) throw new Error('测试排队期间合入来源工作树 HEAD 或文件发生变化，请重新审查')
        }
        if (headSha) {
          const now = await readReviewBinding(cwd, { repoPath: project.repoPath, depsFrom })
          if (!now.clean || now.headSha !== headSha) throw new Error('测试排队期间工作树 HEAD 或文件发生变化，请重新测试')
        } else if (!statSync(cwd).isDirectory()) throw new Error('测试工作目录不可用')
      }
      // #466 The live count belongs to one run of the gate. When it is over the fields go, without an event of their own:
      // the card keeps the last count until its next activity, which comes without them.
      const run = async (runCommand, fallback = false) => {
        let admission
        try {
          if (runCommand) {
            admission = await testAdmission.acquire({
              merge: requireFull, mergeRoot: worktreesRoot, files: manifest,
              renderFiles: manifest ? selection?.tiers?.render?.files ?? 0 : 0,
              scope: resolveTestScope(project?.repoPath || cwd),
              signal: ac.signal, onWait: showWait, verify,
              memory: fresh => memoryGuard?.check({ fresh }),
            })
            if (!admission || ac.signal.aborted) return null
            showWait(null)
            if (fallback) announce(fullCommand, projectScope)
            else startGate()
          }
          return await runDeterministicTestGate({
            command: runCommand, cwd, timeoutMs, signal: ac.signal, todoId, todoNumber: number,
            admission, manifest,
            onGateProgress(counts) {
              const act = sessionActivity.get(String(todoId))
              if (act?.stage !== 'gate') return
              for (const field of GATE_PROGRESS_FIELDS) act[field] = counts[field]
              act.updatedAt = clock()
              emitLiveActivityThrottled(todoId)
            },
          })
        } finally {
          admission?.release()
          if (places.size && !isDisposed()) showWait(null)
          const act = sessionActivity.get(String(todoId))
          if (act) for (const field of GATE_PROGRESS_FIELDS) delete act[field]
        }
      }
      let gate = await run(cmdText)
      if (!gate) return { cancelled: true }
      if (selection?.command && !ac.signal.aborted && affectedRunMissing(gate)) {
        selection = { reason: `受影响的测试未能执行（rc=${gate.exitCode}）` }
        db.appendTodoTimeline(todoId, `${selection.reason}，改跑${partial ? '项目测试命令（选测/预览，不算全量）' : '全量测试门禁'}：${clampText(fullCommand, 160)}`)
        manifest = null
        gate = await run(fullCommand, true)
        if (!gate) return { cancelled: true }
      }
      if (headSha && gate.exitCode === 0 && !ac.signal.aborted) {
        const after = await readReviewBinding(cwd, { repoPath: project.repoPath, depsFrom })
        if (!after.clean || after.headSha !== headSha) {
          throw new Error('测试门禁期间工作树 HEAD 或文件发生变化，结果失效，请重新测试')
        }
      }
      const { runManifest, ...ran } = gate
      gate = ran
      let rerunPlan = null
      let worktreeMutated = false
      if (headSha) {
        // #573 / #624 The command line can be a full run. Whether it was one, the manifest of the runner has to show.
        const proof = selection?.command || partial
          ? null
          : rerunTarget
            ? await proveMergedRerun({
                gate, runManifest, baseManifest: rerunTarget.baseManifest, rerunFiles: rerunTarget.files,
                repoPath: cwd, headSha, baseSha: gateDrift?.baseTipSha,
              })
            : await proveFullRun({
                gate, runManifest, repoPath: cwd, headSha, baseSha: gateDrift?.baseTipSha,
              })
        gate = { ...stampGateScope(gate, { command: fullCommand, selection, scripts, proof }), headSha, testCommandDigest: testCommandDigest(fullCommand) }
        if (requireFull && !rerunTarget && !partial && gate.executed && gate.exitCode !== 0 && runManifest && !ac.signal.aborted) {
          // #624 Must re-verify worktree cleanliness and HEAD before reusing passing results from a failed run:
          // a failing test may have dirtied tracked/untracked files that other passing tests relied on.
          const after = await readReviewBinding(cwd, { repoPath: project.repoPath, depsFrom }).catch(() => null)
          let intact = Boolean(after?.clean && after.headSha === headSha)
          if (intact) {
            for (const source of sources) {
              const sourceNow = await readReviewBinding(source.worktreePath, { repoPath: project.repoPath }).catch(() => null)
              if (!sourceNow?.clean || sourceNow.headSha !== source.headSha) { intact = false; break }
            }
          }
          if (intact) {
            rerunPlan = await planFailedFilesRerun({
              gate, runManifest, command: fullCommand, scripts, repoPath: cwd, headSha, baseSha: gateDrift?.baseTipSha,
            })
          } else {
            worktreeMutated = true
            log?.warn?.('[core] stage2 failed run left mutated worktree; skipping targeted rerun', {
              todoId, headSha, afterHeadSha: after?.headSha || '', clean: Boolean(after?.clean), dirtyCount: Number(after?.dirtyCount || 0),
            })
          }
        }
      }
      if (compactDrift) gate.baseDrift = compactDrift
      return {
        gate,
        cancelled: ac.signal.aborted,
        baseDrift: gateDrift,
        ...(rerunPlan ? { rerunPlan } : {}),
        ...(worktreeMutated ? { worktreeMutated: true } : {}),
      }
    } finally {
      for (const id of [todoId, ...riders]) if (activeGates.get(id)?.ac === ac) activeGates.delete(id)
      abortController.signal.removeEventListener('abort', onGlobalAbort)
    }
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

  function finishTodo(id, patch, journal) {
    const finished = db.finishTodoWithPendingJournal(id, patch, journal)
    if (!syncWorkJournal(id, false)) return finished
    return { ...db.appendTodoTimeline(id, '完工流水待同步，可使用 retry_merge 补写'), journalPending: true }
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
  // #377 What a restart would interrupt now. The kernel asks before it updates itself.
  const inFlightWork = () => ({
    cards: new Set([activeBuilds, reservingBuilds, settlingRuns, activeGates, activeReviews, reservingReviews, inFlightMerges].flatMap(group => [...group.keys()])).size,
    topics: activeTopicRuns.size,
  })
  const lastQuotaProbeAt = new Map() // agentId -> ms of the last automatic quota probe (#75)
  let lastAutoHealAt = 0
  let autoHealInFlight = false
  let scheduleTimer = null
  let watchdogTimer = null
  let shuttingDown = false
  let disposed = false
  const rpcView = new AsyncLocalStorage() // #59: per-RPC client view for getStateSnapshot (see dispatchRpc)

  function gateOwnerFor(todo, project = null) {
    if (!todo || !isDeployKind(todo.kind)) return 'chief'
    const proj = project || db.getProject(todo.projectId)
    if (proj?.requireHumanForDeploy !== false) return 'human'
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

  // #482 The tier stays empty until the session has read it back.
  function initialSpeedState(mode) {
    const requestedSpeedMode = normalizeSpeedMode(mode)
    return { requestedSpeedMode, currentSpeedTier: '', speedStatus: requestedSpeedMode === 'inherit' ? 'skipped' : 'pending', speedReason: '' }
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
      ...initialSpeedState(prev.requestedSpeedMode),
    }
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
      ...initialSpeedState(config.speedMode),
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
      toolWindowStartedAt: null,
      toolProbe: null,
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

  function* lastTurnMessages(sessionId) {
    if (!runtime || !sessionId) return
    const recent = runtime.settlementMessages
      ? runtime.settlementMessages(sessionId, 30)
      : (runtime.messages(sessionId, { limit: 30, tail: true })?.messages || []).toReversed()
    for (const msg of recent) {
      if (msg?.role === 'user') break
      yield msg
    }
  }

  function readLastTurnToolCalls(sessionId) {
    try {
      let total = 0
      for (const msg of lastTurnMessages(sessionId)) {
        total += msg?.toolCallsCount ?? (Array.isArray(msg?.tool_calls) ? msg.tool_calls.length : 0)
      }
      return total
    } catch {
      return 0
    }
  }

  function emit(type, payload = {}) {
    if (TOPIC_FAULT_EVENTS.has(type) && payload?.topicId) payload = withTopicLocator(type, payload)
    try {
      // The channels belong to the administrator, so they stay silent about everybody else's work.
      if (!db.accounts.ofEvent(payload)) notifications.enqueue(type, payload)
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

  // #347 The installed binaries behind the rows, kept between looks (src/harness/install-detections.mjs). A change found
  // in the background re-sends the rows, like every other change of theirs.
  const installDetections = createInstallDetections({
    manifests: () => registry?.list?.() || [],
    detect: manifest => {
      const install = detectHarnessInstall(manifest, { env: discoveryEnv || process.env, ...(discoveryHome === undefined ? {} : { home: discoveryHome }) })
      return { install, update: harnessUpdater.inspectInstall(manifest, install.followed || undefined) }
    },
    onDetected: manifest => requestHarnessVersion(manifest, harnessRow(manifest).status),
    onChange: harnessId => { if (!shuttingDown) emitHarnesses(harnessId, harnessRows()) },
    log,
  })
  for (const manifest of registry?.list?.() || []) installDetections.detectNow(manifest)
  installDetections.markAnnounced() // nobody has been shown anything else yet

  function emitHarnesses(harnessId, harnesses = listAvailableHarnesses()) {
    installDetections.markAnnounced()
    emit('core.harnesses.updated', { harnessId, harnesses })
  }

  /** The rows with every installation looked at now (synchronous filesystem reads). */
  function listAvailableHarnesses() {
    for (const manifest of registry?.list?.() || []) {
      installDetections.detectNow(manifest)
      requestHarnessVersion(manifest, harnessRow(manifest).status)
    }
    return harnessRows()
  }

  /** The rows of a state snapshot: installations as last seen, adapter and catalog state as of now. Reads no files. */
  function snapshotHarnesses() {
    installDetections.revalidate()
    return harnessRows()
  }

  // #58: one row per registered manifest (engine is a free id, no enum). Capabilities come from the manifest;
  // `status` is measured (src/harness/status.mjs): never "available" until this process opened a real session.
  function harnessRow(m) {
    const meta = m._meta?.['infinite-code'] || {}
    const engine = meta.engine || stripAcpSuffix(m.id)
    const caps = meta.capabilities || {}
    const matrix = {}
    for (const k of ['interject', 'checkpoint', 'compaction']) matrix[k] = caps[k] === undefined ? null : caps[k]
    const adapter = adapterForEngine(engine)
    const detected = installDetections.get(m.id)
    const status = harnessStatus({
      manifest: m,
      adapter,
      noEngine: !adapters,
      discovery: discovery.peekEntry(m.id),
      probing: discovery.isProbing(m.id),
      adapterCatalogSuperseded: isAdapterCatalogSuperseded(m.id, adapter),
      detection: detected?.install ?? null,
    })
    const update = detected ? harnessUpdater.statusFor(m, { install: detected.update, currentVersion: status.installedVersion || '', adapter }) : null
    return {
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
      status: update ? { ...status, update } : status,
    }
  }

  function harnessRows() {
    const items = (registry?.list?.() || []).map(harnessRow)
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
      read?.then(changed => { if (changed && !shuttingDown) emitHarnesses(manifest.id) }, () => {})
    }
  }

  function readLastAssistantReply(sessionId) {
    try {
      for (const msg of lastTurnMessages(sessionId)) {
        if (msg?.role === 'assistant') return String(msg.content || '').trim()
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

  // A drift object is fresh for each read, even on a Git cache hit. Carry its preflight manifest only
  // until the synchronous snapshot/queue judgement. Never serialize scripts into cards or drift records.
  const previewScripts = new WeakMap()
  // #573 Whether the project is bound to the run manifest, kept the same way.
  const previewManifest = new WeakMap()
  const manifestForPreview = drift => Boolean(drift && previewManifest.get(drift))
  const isManifestRequired = async (repoPath, headTree, baseTip) => (
    await hasRunManifest(repoPath, baseTip) || await hasRunManifest(repoPath, headTree)
  )
  function scriptsForPreview(todo, project, binding, drift) {
    if (!binding?.clean || !binding.headSha || (drift?.headSha && binding.headSha !== drift.headSha)) return null
    if (!needsTestScripts(project?.testCommand)) return null
    if (drift?.status === 'diverged') return previewScripts.get(drift) ?? null
    return readTestScripts(todo.worktreePath)
  }

  async function readTodoBaseDrift(todo, project, { checkConflict = true, preview = true } = {}) {
    if (!todo?.worktreePath || !project || isWorkspaceProject(project)) return null
    if (!existsSync(todo.worktreePath)) return null
    try {
      let tree = ''
      const drift = await inspectBaseBranchDrift({
        repoPath: project.repoPath || '',
        worktreePath: todo.worktreePath,
        baseBranch: todo.baseBranch || project.defaultBranch || 'main',
        baseSha: todo.baseSha || '',
        checkConflict,
        onMergeTree: value => { tree = value },
      })
      if (preview && tree && needsTestScripts(project.testCommand)) {
        previewScripts.set(drift, parseTestScripts(await readTreePackageJson(project.repoPath, tree)))
      }
      if (preview && drift?.available && project.testCommand) {
        previewManifest.set(drift, await isManifestRequired(project.repoPath, tree || drift.headSha, drift.baseTipSha).catch(() => false))
      }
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
        const choices = db.listAgents({ accountId: project.accountId })
          .filter(a => a.role !== 'reviewer' && a.role !== 'chief' && !owners.has(a.id))
          .map(a => `${a.name} (${a.id}) — ${clampText(a.description || a.roleLabel || a.role, 160)}`)
        throw Object.assign(
          new Error(`临时任务必须指定 agent_id。可选 Agent 和能力：${choices.join('；') || '暂无，请先配置通用执行 Agent'}`),
          { code: 'AGENT_DISPATCH_FORBIDDEN', status: 400 },
        )
      }
      return { agentId: '', overridden: false, overrideNote: '' }
    }
    const target = adhoc ? requireAdhocAgent(requestedAgentId) : db.findAgentByRef(rawRef, project?.accountId)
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
    accountId = project?.accountId ?? (todo ? db.accounts.ownerOf(todo) : undefined),
  } = {}) {
    const rawRef = String(requestedReviewerId || '').trim()
    if (!rawRef) return { reviewerAgentId: '' }
    const target = db.findAgentByRef(rawRef, accountId)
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

  function validateChiefProjectAgents({ project = null, ownerAgentId, reviewerAgentId, caller = 'chief', accountId = project?.accountId } = {}) {
    const out = {}
    const projName = project ? (project.displayName || project.name || project.id) : '新建项目'
    if (ownerAgentId !== undefined) {
      const rawOwner = String(ownerAgentId || '').trim()
      const curOwner = project?.ownerAgentId ? db.getAgent(project.ownerAgentId) : null
      if (caller === 'chief' && curOwner) {
        const resolved = rawOwner ? db.findAgentByRef(rawOwner, accountId) : null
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
        const target = db.findAgentByRef(rawOwner, accountId)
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
        const revCheck = validateChiefReviewerDispatch({ project, requestedReviewerId: rawRev, caller, accountId })
        out.reviewerAgentId = revCheck.reviewerAgentId
      }
    }
    return out
  }

  // #578 `accountId`: whose team stands in when the preferred agent is gone. Left out, it is the administrator's.
  function pickAgentByRole(preferredId, fallbackRole, accountId = '') {
    if (preferredId) {
      const found = db.findAgentByRef(preferredId, accountId)
      if (found) {
        const badBuilder = fallbackRole === 'builder' && (found.role === 'chief' || found.role === 'reviewer')
        const badReviewer = fallbackRole === 'reviewer' && found.role === 'chief'
        if (!badBuilder && !badReviewer) return found
      }
    }
    const all = db.listAgents({ accountId })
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

  // #298: `task` is the card's own title and specification. Only counts reach the log, never the text.
  function collectRelevantMemories({ projectId = '', agentId = '', purpose = '', todoId = '', topicId = '', budget = null, task = null } = {}) {
    if (!db.getSettings().memoryEnabled) return ''
    const { text, stats } = db.selectMemoryHome({ projectId, agentId, budget, task })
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

  // #431 Where a wake of this card goes. The topics it is bound to come first, its watch before its topic_id; `lost` =
  // those that do not exist or are archived. When all of them are lost: the most recently active Chief topic of the
  // project, and for a binding that names no topic at all also one of the same Chief outside it.
  function resolveWakeTopic(todo, wokenTopicId = '') {
    const lost = []
    for (const id of new Set([db.getTodoWatch(todo.id)?.topicId, todo.topicId, wokenTopicId].filter(Boolean))) {
      const topic = db.getTopic(id)
      if (topic && !topic.archived) return { topic, lost }
      lost.push({ id, archived: Boolean(topic) })
    }
    if (!lost.length) return { topic: null, lost } // a card without a managing topic wakes nobody
    const latest = topics => topics.filter(t => !t.archived && !t.executorAgentId)
      .sort((a, b) => b.lastMessageAt - a.lastMessageAt || b.updatedAt - a.updatedAt)[0] || null
    const accountId = db.accounts.ownerOf(todo)
    const chiefAgentId = db.getChiefAgentId(accountId)
    const topic = latest(db.listTopics({ projectId: todo.projectId }))
      || (lost.some(x => x.archived) ? null : latest(db.listTopics({ accountId }).filter(t => t.chiefAgentId === chiefAgentId)))
    return { topic, lost }
  }

  // `wokenTopicId`: the topic an earlier delivery of this wake was meant for (resend pass).
  // `notifyOnly`: #623 asynchronous informational notice (logs to wake_log + emits core.wake, never spawns a Chief LLM turn).
  async function wakeManagingTopic(todo, trigger, detail = '', { wakeKey = '', originRunId = '', baseDrift = undefined, wokenTopicId = '', notifyOnly = false } = {}) {
    if (shuttingDown) return null
    if (todo.topicId && !db.getTopic(todo.topicId)) {
      const [repaired] = db.repairTodoTopics(todo.id)
      if (repaired) todo = { ...todo, topicId: repaired.topicId } // updatedAt stays: the wake key is built from it
    }
    const { topic, lost } = resolveWakeTopic(todo, wokenTopicId)
    const lostText = lost.map(x => `${x.id} ${x.archived ? '已归档' : '不存在'}`).join('、')
    // #59: an archived topic is never woken (no prompt, no notification event); the skip is logged once per wake.
    for (const { id, archived } of lost) {
      if (topic && !archived) continue // the delivery below says so in its own row
      db.appendWakeLog({ topicId: id, todoId: todo.id, trigger, status: archived ? 'skipped_archived' : 'failed_no_topic', summary: detail || `${todo.title} -> ${todo.phase}` })
    }
    if (!topic) {
      const event = `唤醒总管未送达（${trigger}）：卡片绑定的话题 ${lostText}，也没有可兜底的话题。请总管用 watch_todos 重新绑定后跟进`
      if (lost.length && !db.getTodo(todo.id)?.timeline.some(e => e.event === event)) {
        db.appendTodoTimeline(todo.id, event, { at: clock(), kind: 'autonomy.wake.no_topic' })
      }
      return null
    }
    const topicId = topic.id
    const rerouted = lost.length ? `（注：卡片原绑定话题 ${lostText}，本次兜底投递到本话题；如需改绑请用 watch_todos）` : ''
    if (notifyOnly) {
      const summary = rerouted ? `[唤醒兜底] ${rerouted}\n${detail || `${todo.title} -> ${todo.phase}`}` : (detail || `${todo.title} -> ${todo.phase}`)
      db.appendWakeLog({ topicId, todoId: todo.id, trigger, status: 'sent', summary, phase: todo.phase || '', at: clock() })
      emit('core.wake', { topicId, todoId: todo.id, trigger, phase: todo.phase, notifyOnly: true })
      return { topicId, trigger, notifyOnly: true }
    }
    const project = db.getProject(todo.projectId)
    const agentName = todo.agentId ? (db.getAgent(todo.agentId)?.name || '') : ''
    const drift = (trigger === 'merged' || trigger === 'completed' || isTerminalPhase(todo.phase))
      ? null
      : (baseDrift !== undefined
          ? (baseDrift?.available ? baseDrift : null)
          : topic.autopilot ? await readTodoBaseDrift(todo, project) : null) // #444 only an AUTO topic gets the prompt
    if (shuttingDown) return null
    const prompt = buildAutomatedWakePrompt({ trigger, todo, project, detail, agentName, baseDrift: drift }) + (rerouted && `\n\n${rerouted}`)
    if (rerouted) detail = `[唤醒兜底] ${rerouted}\n${detail || `${todo.title} -> ${todo.phase}`}`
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
    assertAgent(db, agent, config)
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
        // First migrated turn: the new session is only linked by startExecutorTurn below.
        migration && !reuse ? db.selectDocumentIndex({topicId:topic.id,executor:true}).text : '',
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

  // The config a Chief turn of this topic starts with. Shared by launchTopicTurn and the compaction pre-check.
  function pickTopicConfig(topic, chief, overrideConfigId = '') {
    const directCfg = !overrideConfigId ? resolveTopicDirectConfig(topic) : null
    const pick = directCfg
      ? { config: directCfg, index: -1 }
      : pickStartConfig({
          agent: chief || { harness: defaultHarness, authMode: 'native' },
          preferredConfigId: overrideConfigId || topic.activeConfigId || '',
          explicit: Boolean(overrideConfigId),
          cooldowns: chief ? db.listCooldownsForAgent(chief.id) : [],
          quotaSnapshots: db.listQuotaProviders(),
          nowMs: clock(),
        })
    return { pick, directCfg }
  }

  // ---- Topic serial conversation & queue ----
  // Synchronous through rt.run and activeTopicRuns registration. Queue removal follows acceptance.
  // triedConfigIds: configs already tried in the current failover round (see mergeTriedConfigIds).
  function launchTopicTurn(topic, text, { overrideConfigId = '', freshSession = false, meta = {}, logged = true, messageId = '', triedConfigIds = [] } = {}) {
    if (meta.role === 'executor') return launchExecutorTurn(topic, text, { meta, overrideConfigId, freshSession, logged, messageId, triedConfigIds })
    const rt = ensureRuntimeAvailable()
    // #130: neither a fresh session (fallback, an unsettled one) nor a reused one may start around an unconfirmed stop.
    assertTopicStopConfirmed(topic)
    const chief = pickAgentByRole(topic.chiefAgentId || db.getSettings().chiefAgentId, 'chief', topic.accountId)
    const { pick, directCfg } = pickTopicConfig(topic, chief, overrideConfigId)
    assertAgent(db, chief, pick.config, directCfg ? topic.id : '')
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
      const created = rt.createSession({ title: `Topic: ${topic.title}`, agent: engine, cwd, modelConfig: pick.config, role: 'chief', ...(migration ? {agentId:chief.id} : {}) })
      sessionId = created.id
      isNewSession = true
    } else {
      rt.setSessionModelConfig?.(sessionId, pick.config)
    }

    const attachmentBlock = formatAttachmentsForAgent(meta?.attachments)
    const turnBody = [String(text || '').trim(), attachmentBlock].filter(Boolean).join('\n\n')
    const { accountId } = topic
    const settings = db.getAccountSettings(accountId)
    const allProjects = db.listProjects({ accountId })
    const allAgents = db.listAgents({ accountId })
    const isColdResume = Boolean(
      !isNewSession
      && sessionId
      && typeof rt.hasLiveSession === 'function'
      && !rt.hasLiveSession(sessionId),
    )
    const memSelection = settings.memoryEnabled
      ? db.selectMemoryHome({ projectId: project?.id, agentId: chief?.id, chief: true, seed: isNewSession || isColdResume, task: memoryTaskContext({ topic }) })
      : { memories: [], stats: { total: 0, injected: 0, omitted: 0, injectedIds: [], omittedIds: [] } }
    const docSelection = db.selectDocumentIndex({ projectId: project?.id, topicId: topic.id, chief: true })
    const nextInstructionsKey = computeChiefInstructionsKey({ chief, settings, project, projects: allProjects, agents: allAgents, topic })
    const projectTodos = db.listChiefTodos(project?.id, accountId)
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
      const journal = db.listWorkJournal({ projectId: project?.id, limit: 8, accountId })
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
        const rulesNotice = buildChiefRulesUpdateNotice({
          chief,
          settings,
          project,
          projects: allProjects,
          agents: allAgents,
          topic,
          personTurn: !meta?.automatedWake,
          previousKey: topic.instructionsKey,
        })
        if (rulesNotice) prefixes.push(rulesNotice)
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
      ...(migration && directCfg ? { [catalogTopic]:topic.id } : {}),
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

  const stoppingTopics = new Map() // topicId -> user stop intent for exactly one dispatch
  const isStopping = () => shuttingDown
  const isDisposed = () => disposed
  const {
    serializeSessionEvent, serializeTodoSettlement, readDurableOutbox, readRunSettlement, hasTopicStopIntent,
    acknowledgeAppliedOutbox, pendingOutboxStop, retryAfterStop, withSettlementTransaction, stampSettlement,
    emitCollectedEvents, recordSupersededCardRun, recordOutboxConflict, recordSupersededOutbox,
    hasPendingTopicOutbox, hasPendingTodoOutbox,
    resolveTopicOutboxOwner, resolveTodoOutboxOwner, getTopicRunStatus, getTodoRunStatus,
  } = createOutboxHelpers({
    db, runtime, clock, emit, log, scheduleOutboxRetry,
    activeTopicRuns, stoppingTopics, sessionEventChains, settledRuns, outboxConflicts, outboxHeldByStop,
    pendingBuildGateCache, pendingReviewNudges,
  })

  const {
    sendTopicMessage, drainTopicQueue, resumeTopicQueue, clearTopicQueue, cancelTopicQueueItem, promoteTopicQueueItem,
    updateTopicSettings, dropAutomatedQueue, wakeCarrier, releaseTopicRun, cancelQueuedWakeCopy,
  } = createTopicQueue({
    db, runtime, workspaceDir, emit, isStopping,
    activeTopicRuns, stoppingTopics, lastCompletedTopicRunId,
    hasPendingTopicOutbox, flushPendingTopicOutbox, topicCompacting, topicStopPending, assertTopicStopConfirmed,
    assertNonChiefTopicExecutor, requireTopicExecutor, resolveMessageAttachments, launchTopicTurn, recordTopicFault,
  })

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
    const source = readRunSettlement(rid, { sessionId, outbox, active, liveEvent })
    if (source.deferred || source.skipped) return source
    const { authOutbox, authRun, payload, sid, terminalKind } = source
    const stopIntent = hasTopicStopIntent(topicId, { stopIntentOverride, active, payload, authRun, liveEvent })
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
    const txResult = withSettlementTransaction(
      'topic_settlement', { topicId, runId: rid, terminalKind },
      existing => {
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
      },
    )
    if (txResult.deferred) return txResult
    stampSettlement(rid, txResult.appliedAt || appliedAt, 'topic')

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
          const already = acknowledgeAppliedOutbox(entry)
          if (already) {
            return { alreadyApplied: true, runId: entry.runId, topicId: already.topicId || entry.topicId }
          }
          const ownership = resolveTopicOutboxOwner(entry)
          if (ownership.conflict) {
            const conflictInfo = recordOutboxConflict(entry, ownership)
            return { conflict: conflictInfo }
          }
          if (ownership.missing) {
            try { runtime.markOutboxApplied?.(entry.runId, clock()) } catch {}
            return { missing: true, runId: entry.runId }
          }
          // #130 fail-closed: keep failed/stopped outbox pending while an unconfirmed stop is held on this session.
          const pendingCancel = pendingOutboxStop(entry, ownership)
          if (pendingCancel) {
            retryAfterStop(entry, pendingCancel, () => flushPendingTopicOutbox({ topicId: ownership.owner.id }),
              '[core] deferred outbox after stop confirm failed')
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

  // ---- #256 (OPT-5 Slice 2): Task Card Outbox Settlement (build / review / merge) ----

  // Build and review settlement live in build-settlement.mjs and review-settlement.mjs (#304). Their factories are
  // created next to the merge settlement below, once every helper they capture is initialised.

  // Consume all pending task-card outbox entries (build / review / merge; idempotent, serialized per todo).
  // `waitForMerges`: whether to return only after the auto-merges this pass approved. Each may run a full gate (#331),
  // so the watchdog tick and a user action that merely needs the card settled first do not wait.
  async function flushPendingTodoOutbox({ todoId = '', sessionId = '', drainAfter = true, waitForMerges = drainAfter } = {}) {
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
    const autoMergePlans = []
    const autoReviewPlans = []
    const autoReworkPlans = []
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

        let postMergeWake = null
        const res = await serializeTodoSettlement(tid, async () => {
          if (disposed || inFlightMerges.has(tid) || cancellingTodos.has(tid) || activeGates.has(tid) || settlingRuns.has(tid)) {
            return { skipped: true }
          }
          const already = acknowledgeAppliedOutbox(entry)
          if (already) {
            return { alreadyApplied: true, runId: entry.runId, todoId: already.todoId || tid }
          }
          const ownership = resolveTodoOutboxOwner(entry)
          if (ownership.conflict) {
            const conflictInfo = recordOutboxConflict(entry, ownership)
            return { conflict: conflictInfo }
          }
          if (ownership.missing) {
            try { runtime.markOutboxApplied?.(entry.runId, clock()) } catch {}
            return { missing: true, runId: entry.runId }
          }
          if (ownership.superseded) {
            const at = clock()
            try {
              recordSupersededOutbox(entry, ownership, at)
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
          const pendingCancel = pendingOutboxStop(entry, ownership)
          if (pendingCancel) {
            retryAfterStop(entry, pendingCancel, () => flushPendingTodoOutbox({ todoId: ownership.owner.id }),
              '[core] deferred todo outbox after stop confirm failed')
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
              postMergeWake = mergeReplayWake(mergeOut)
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
              if (revOut?.autoMergePlan) autoMergePlans.push(revOut.autoMergePlan)
              if (revOut?.autoReworkPlan) autoReworkPlans.push(revOut.autoReworkPlan)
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
            if (buildOut?.autoReviewPlan) autoReviewPlans.push(buildOut.autoReviewPlan)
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
          if (drainAfter && !res.result.skipDrain && !shuttingDown && db.listTodoQueue().length > 0) {
            await drainTodoQueue().catch(() => {})
          }
        }
      }
    } finally {
      if (isGlobal) todoOutboxFlushInFlight = false
    }
    // After the pass, so that follow-up dispatches / merges never hold back the settlements of other cards.
    const autoReviews = Promise.all(autoReviewPlans.map(plan => executeAutoReviewAfterGate(plan).catch(err => {
      log?.warn?.('[core] auto-review after outbox replay failed', { todoId: plan.todoId, error: String(err?.message || err) })
    })))
    const autoReworks = Promise.all(autoReworkPlans.map(plan => executeAutoRework(plan).catch(err => {
      log?.warn?.('[core] auto-rework after outbox replay failed', { todoId: plan.todoId, error: String(err?.message || err) })
    })))
    const merges = Promise.all(autoMergePlans.map(plan => executeApprovedAutoMerge(plan).catch(err => {
      log?.warn?.('[core] auto-merge after outbox replay failed', { todoId: plan.todoId, error: String(err?.message || err) })
    })))
    if (waitForMerges) await Promise.all([autoReviews, autoReworks, merges])
    return { applied, conflicts, deferred }
  }

  async function flushPendingOutbox({ topicId = '', todoId = '', sessionId = '', drainAfter = true, waitForMerges = drainAfter } = {}) {
    const topicRes = todoId
      ? { applied: [], conflicts: [], deferred: [] }
      : await flushPendingTopicOutbox({ topicId, sessionId, drainAfter })
    const todoRes = topicId
      ? { applied: [], conflicts: [], deferred: [] }
      : await flushPendingTodoOutbox({ todoId, sessionId, drainAfter, waitForMerges })
    return {
      applied: [...(topicRes.applied || []), ...(todoRes.applied || [])],
      conflicts: [...(topicRes.conflicts || []), ...(todoRes.conflicts || [])],
      deferred: [...(topicRes.deferred || []), ...(todoRes.deferred || [])],
      topic: topicRes,
      todo: todoRes,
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
    accountId = '',
  }) {
    const project = projectId ? db.getProject(projectId) : db.getAdhocProject(topicId ? db.getTopic(topicId)?.accountId : accountId)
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
    if (create) assertTask(db, todo)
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
    if (agentId === undefined || agentId === todo.agentId || todo.projectSystemKey !== 'adhoc') return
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

  // #415 The caller did not say which session to use: after a context overflow the start gets a fresh one, once.
  function autoFreshAfterOverflow(todo) {
    const runs = db.listAppliedSettlements({ todoId: todo.id })
    const errorCode = resolveTodoLastErrorDiagnosis(todo)?.code || ''
    const decision = autoFreshDecision({ runs, errorCode, sessionId: todo.sessionId })
    if (decision !== 'switch') return decision === 'pending'
    db.withTransaction('context_overflow_auto_fresh', () => {
      db.updateAppliedSettlementResult(runs[0].runId, { autoFresh: true })
      db.appendTodoTimeline(todo.id, `检测到上次因上下文超限失败，本次重跑自动使用新会话${todo.worktreePath ? '（保留工作树）' : ''}`, { kind: AUTO_FRESH_KIND })
    })
    log?.info?.('[core] context overflow: this rerun opens a fresh session', {
      todoId: todo.id, number: todo.number, errorCode, failedRunId: runs[0].runId, previousSessionId: todo.sessionId,
    })
    return true
  }

  // #431 A fresh session after a context overflow gets what the overflowed one was still working on (a rework, a note).
  // The rules that close every rework prompt are left out: the task prompt of the new session has them.
  function unfinishedInstructions(todo, project) {
    const closings = new Set()
    for (const sessionContext of ['fresh', 'continued']) {
      for (const queued of [false, true]) {
        const bare = buildFollowUpPrompt({ todo: { ...todo, title: '' }, project, queued, sessionContext })
        closings.add(bare.slice(bare.indexOf('\n\n')))
      }
    }
    return overflowedInstructions(db.listAppliedSettlements({ todoId: todo.id }), {
      instructionsOf: runId => runtime?.getRun?.(runId)?.meta?.instructions, closings: [...closings],
    })
  }

  async function startBuild({
    todoId,
    agentId,
    configId = '',
    explicitConfig = false,
    withPlan = false,
    fresh, // left out = continue the card's session, except after a context overflow (#415)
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
    // #623: origin tag when startBuild is reached via autoReworkOnChangesRequested fallback or recovery.
    autoRework = false,
    autoReworkMeta = null,
    autoReworkRecovery = '',
  }) {
    if (shuttingDown) return { cancelled: true }
    // #426 The queue drain has asked already. Asked first, so that admission below stays synchronous.
    if (memoryGuard && !fromQueue) {
      await memoryGuard.check()
      if (shuttingDown) return { cancelled: true }
    }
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
    const autoReworkAllowedPhases = autoReworkRecovery === 'restart_resume'
      ? ['failed', 'queued', 'review', 'building']
      : (autoReworkRecovery === 'heal_reopen'
          ? ['todo', 'queued', 'review', 'building']
          : (autoReworkRecovery === 'failover' ? ['failed', 'queued', 'review', 'building'] : ['queued', 'review', 'building']))
    const autoReworkSourceLabel = autoReworkRecovery === 'restart_resume'
      ? '内核重启续跑'
      : (autoReworkRecovery === 'heal_reopen'
          ? '停滞自愈重开'
          : (autoReworkRecovery === 'failover'
              ? '构建故障换模前'
              : (fromQueue ? '并发槽位/排队恢复（新会话回退）' : '自动返工（新会话回退）')))
    if (autoRework) {
      const guard = await checkAutoReworkGuard({
        todoId: todo.id,
        project,
        allowedPhases: autoReworkAllowedPhases,
        expectedReworkCount: autoReworkMeta?.expectedReworkCount ?? null,
        expectedReviewedAt: autoReworkMeta?.expectedReviewedAt ?? null,
        reviewSummary: autoReworkMeta?.reviewSummary || '',
        ignoreOwnQueue: true,
        requireSession: false,
      })
      if (shuttingDown) return { cancelled: true }
      if (!guard.eligible) {
        return parkBlockedAutoRework(guard, {
          sourceLabel: autoReworkSourceLabel,
          reviewSummary: autoReworkMeta?.reviewSummary || '',
          autoReworkRecovery,
        })
      }
      todo = guard.todo || db.getTodo(todoId)
      if (!todo) throw new Error(`Todo not found: ${todoId}`)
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
    if (migration) assertAgent(db, builderAgentForTodo(todo, resolvedAgentId, project))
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
    if (fresh === undefined || fresh === null) {
      fresh = autoFreshAfterOverflow(todo)
      if (fresh) todo = db.getTodo(todo.id)
    }
    if (queuedRow && !queuedRow.resume) withPlan ||= queuedRow.withPlan
    if (retryOf) extraPrompt = retryInstructions(retryOf, queuedRow)
    const unfinished = fresh && !retryOf ? unfinishedInstructions(todo, project) : ''
    // A start that waited in the queue already has them among its notes.
    if (unfinished && ![extraPrompt, ...(queuedRow?.startNotes || [])].some(text => text.includes(unfinished))) {
      extraPrompt = [unfinished, extraPrompt].filter(Boolean).join('\n\n')
    }
    const supersededLine = queuedRow?.resume && !retryOf && !fromQueue ? [{ at: Date.now(), event: supersededResumeEvent(queuedRow, '被本次启动取代') }] : []
    // #346 The start supersedes a decision that was still open. Its card closes once the task has left `confirm`: a start
    // that is refused before that keeps the question and the card to answer it with.
    const wasWaiting = todo.phase === 'confirm'
    const closeWaitingDecision = () => {
      if (wasWaiting) settleSupersededCardsForTodo(todo.id, { kinds: ['decision'], via: 'start_build', actor: caller })
    }

    // #623: if an auto-rework fallback into startBuild has to re-queue (memory pressure, concurrency, quota, or deps),
    // preserve the `resume.autoRework` origin tag in todo_queue instead of overwriting with an untagged start row.
    const keepAutoReworkQueued = ({ memoryHeld = false, quotaPause = null, waitingOnDeps = false, blockedBy = [] } = {}) => {
      const curRow = db.getTodo(todo.id) || todo
      const queuedTodo = curRow.phase === 'queued'
        ? curRow
        : db.updateTodo(todo.id, { phase: 'queued', reviewSha: '' })
      let finalItem = db.getTodoQueueItem(todo.id)
      if (!finalItem?.resume?.autoRework) {
        const carriedNotes = finalItem && !finalItem.resume ? (finalItem.startNotes || []) : []
        if (finalItem && !finalItem.resume) db.removeTodoFromQueue(todo.id)
        const promptText = [extraPrompt, ...carriedNotes].filter(Boolean).join('\n\n') || '请按审查意见继续完成自动返工'
        finalItem = db.upsertTodoQueueResume({
          todoId: todo.id,
          projectId: project.id,
          priority: RESUME_QUEUE_PRIORITY,
          reason: '自动返工',
          resume: {
            prompt: promptText,
            followUps: [],
            keepPhase: false,
            autoRework: true,
            ...(autoReworkMeta ? { autoReworkMeta } : {}),
          },
        })
      }
      if (quotaPause) notePausedOnCard(todo.id, quotaPause, builderAgentForTodo(queuedTodo, resolvedAgentId))
      if (memoryHeld) memoryHold.showBuild(todo.id)
      const latestTodo = db.getTodo(todo.id) || queuedTodo
      const out = {
        queued: true,
        todo: latestTodo,
        queueItem: db.getTodoQueueItem(todo.id) || finalItem,
        ...(memoryHeld ? { memoryHeld: true } : {}),
        ...(quotaPause ? { quotaPaused: true, pause: quotaPauseView(quotaPause) } : {}),
        ...(waitingOnDeps ? { waitingOnDeps: true, blockedBy } : {}),
      }
      emit('core.todo.queued', out)
      return out
    }

    // Block admission when upstream dependsOn cards are not yet `done`; park cleanly in todo_queue for auto-unlock.
    const unmetDeps = db.getUnmetDependencies(todo)
    if (unmetDeps.length > 0) {
      if (autoRework) return keepAutoReworkQueued({ waitingOnDeps: true, blockedBy: unmetDeps })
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
      closeWaitingDecision()
      emit('core.todo.queued', { todo: queuedTodo, queueItem, waitingOnDeps: true, blockedBy: unmetDeps })
      return { queued: true, waitingOnDeps: true, blockedBy: unmetDeps, todo: queuedTodo, queueItem: db.getTodoQueueItem(todo.id) || queueItem }
    }

    // #75 quota gate: every model config of the builder is in quota cooldown → do not start (it would only hit
    // the same wall). The card waits in todo_queue as a start row with its original intent; the extra prompt rides
    // along as a start note. It leaves the queue when the pause is lifted (继续 / cooldown expiry / probe).
    const quotaPause = quotaPauseForTodo(todo, resolvedAgentId)
    if (quotaPause) {
      if (autoRework) return keepAutoReworkQueued({ quotaPause })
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
      closeWaitingDecision()
      emit('core.todo.queued', { todo: pausedTodo, queueItem, quotaPaused: true })
      return { queued: true, quotaPaused: true, pause: quotaPauseView(quotaPause), todo: pausedTodo, queueItem: db.getTodoQueueItem(todo.id) }
    }

    const memoryHeld = Boolean(memoryGuard?.holding())
    if (memoryHeld || occupiedBuildSlots() >= maxConcurrent) {
      if (autoRework) return keepAutoReworkQueued({ memoryHeld })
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
          { at: Date.now(), event: memoryHeld ? '系统内存紧张，暂缓启动，进入构建队列，内存恢复后自动开始' : `已达并发上限 (${maxConcurrent})，进入构建队列` },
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
      closeWaitingDecision()
      if (memoryHeld) memoryHold.showBuild(todo.id)
      const waiting = { todo: memoryHeld ? db.getTodo(todo.id) : queuedTodo, queueItem: finalQueueItem, ...(memoryHeld ? { memoryHeld } : {}) }
      emit('core.todo.queued', waiting)
      return { queued: true, ...waiting }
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
        branchName = branchName || `infinite-code/${project.id}-${todo.number}`
        worktreePath = worktreePath || cardWorktreePath(project, todo)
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
    if (autoRework) {
      const postPrepGuard = await checkAutoReworkGuard({
        todoId: todo.id,
        project,
        baseDrift: buildBaseDrift,
        allowedPhases: autoReworkAllowedPhases,
        expectedReworkCount: autoReworkMeta?.expectedReworkCount ?? null,
        expectedReviewedAt: autoReworkMeta?.expectedReviewedAt ?? null,
        reviewSummary: autoReworkMeta?.reviewSummary || '',
        ignoreOwnQueue: true,
        requireSession: false,
      })
      if (shuttingDown || preparation.cancelled) return { cancelled: true, todo: db.getTodo(todo.id) }
      if (!postPrepGuard.eligible) {
        return parkBlockedAutoRework(postPrepGuard, {
          sourceLabel: autoReworkSourceLabel,
          reviewSummary: autoReworkMeta?.reviewSummary || '',
          autoReworkRecovery,
        })
      }
      if (db.getTodoQueueItem(todo.id)?.dispatchId !== preparation.dispatchId) return { cancelled: true, todo: db.getTodo(todo.id) }
      todo = postPrepGuard.todo || db.getTodo(todo.id)
      if (!todo) return { cancelled: true }
      assertStopConfirmed(todo)
    }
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
        ...(migration ? {agentId:builder.id} : {}),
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
    timeline.push({ at: Date.now(), kind: 'build.start', event: `启动构建：${builder.name} / ${formatConfigLabel(pick.config, pick.index)}` })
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
    closeWaitingDecision()
    settleLeftGate(todo.id, { via: 'start_build', actor: caller })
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
    const overflowNotice = unfinished
      ? '[换新会话] 上一轮会话收到下面的指令后因上下文超限中断，指令尚未完成。请先检查工作树当前状态（已有改动、提交与测试结果），在此基础上按指令继续；不要从头重做。'
      : ''
    const instructions = [restartNotice, overflowNotice, extraPrompt, followUpsText(startNotes)].filter(Boolean).join('\n\n')
    const prompt = buildWorkerPrompt({
      todo: updated,
      project,
      agent: builder,
      memoryHome: collectRelevantMemories({ projectId: project.id, agentId: builder.id, purpose: 'build', todoId: todo.id, task: memoryTaskContext({ todo: updated }) }),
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
        ...(autoRework ? { autoRework: true, ...(autoReworkMeta ? { autoReworkMeta } : {}) } : {}),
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
      ...(autoRework ? { autoRework: true, ...(autoReworkMeta ? { autoReworkMeta } : {}) } : {}),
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
  function hasBuildSlot(todoId, { ignoreQueuedRow = false } = {}) {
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
    if (memoryGuard?.holding()) return false // #426
    return occupiedBuildSlots() < maxConcurrentBuilds() && (ignoreQueuedRow || !db.getTodoQueueItem(todoId))
  }

  // ── #75 quota gate ──────────────────────────────────────────────────────────────────────────────────────────
  // Pause unit = one agent (its builds). Different agents may sit on different providers, so one exhausted
  // account must not stop the others. The gate is derived from config_cooldowns (quotaGateStatus) and mirrored in
  // the quota_pauses ledger so the pause has a visible start, reason, ETA and an audited end.
  function builderAgentForTodo(todo, agentId = '', project = null) {
    if (!todo) return null
    const proj = project || db.getProject(todo.projectId)
    if (proj?.systemKey === 'adhoc') return db.getAgent(todo.agentId)
    return pickAgentByRole(agentId || todo.agentId || proj?.ownerAgentId || '', 'builder', proj?.accountId)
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
        ? '仅检查了凭据，未读取余额'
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
    autoRework = false,
    autoReworkMeta = null,
  }) {
    if (todo.projectSystemKey === 'adhoc') requireAdhocAgent(todo.agentId)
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
            // #623: an explicit non-auto follow-up supersedes the auto-rework origin tag; otherwise keep it.
            ...(autoRework
              ? { autoRework: true, ...(autoReworkMeta ? { autoReworkMeta } : {}) }
              : { autoRework: false, autoReworkMeta: null }),
          }
        : {
            prompt,
            followUps: [],
            keepPhase,
            ...(midRunId ? { queuedDuringRunId: midRunId } : {}),
            ...(midDispatchId ? { queuedDuringDispatchId: midDispatchId } : {}),
            ...((midRunId || midDispatchId) ? { queuedAt: queuedAt || clock() } : {}),
            ...(caller ? { caller } : {}),
            ...(autoRework ? { autoRework: true, ...(autoReworkMeta ? { autoReworkMeta } : {}) } : {}),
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
            : memoryGuard?.holding()
              ? `系统内存紧张，暂缓启动，已排队：${reason}。本次指令已保存，内存恢复后自动继续`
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

  const cardWorktreePath = (project, todo) => join(worktreesRoot, `${project.id}-${todo.number}-${todo.id.slice(-4)}`)

  // #417 A closed session is restored in its directory, and the merge has removed the card's worktree. A start makes it
  // again at the same path and goes on in the same session. '' = nothing is missing.
  function missingWorktree(todo, rt) {
    const cwd = rt.isParked?.(todo.sessionId) ? rt.getSession?.(todo.sessionId)?.cwd : ''
    return cwd && !existsSync(cwd) ? cwd : ''
  }

  function noteSessionReplaced(sessionId) {
    const todo = db.getTodoBySessionId(sessionId)
    if (todo) db.appendTodoTimeline(todo.id, '引擎会话关闭后未能恢复，已改用新的引擎会话继续；此前的对话不在它的上下文里')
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
    const missing = missingWorktree(todo, rt)
    if (missing && (missing !== cardWorktreePath(project, todo) || !isCodeKind(todo.kind) || isWorkspaceProject(project))) return false
    return project?.systemKey !== 'adhoc' || existing?.cwd === project.repoPath
  }

  async function launchOrFallbackResume({ todo, project, buildConfig, prompt, fallbackReason, previousPhase, sourceId, autoRework = false, autoReworkMeta = null }) {
    const rt = ensureRuntimeAvailable()
    const resumable = canResumeBuild(todo, project, rt, buildConfig)
    if (resumable && missingWorktree(todo, rt)) {
      db.appendTodoTimeline(todo.id, `原工作树已清理，重建后在原会话中继续（${fallbackReason}）`)
      return startBuild({
        todoId: todo.id, extraPrompt: prompt, auto: true, fromQueue: sourceId !== undefined,
        ...(autoRework ? { caller: 'kernel', autoRework: true, autoReworkMeta } : {}),
      })
    }
    if (!resumable) {
      db.appendTodoTimeline(todo.id, `原会话已不可用，改用新会话执行（${fallbackReason}）`)
      return startBuild({
        todoId: todo.id, fresh: true, extraPrompt: prompt, auto: true, fromQueue: sourceId !== undefined,
        ...(autoRework ? { caller: 'kernel', autoRework: true, autoReworkMeta } : {}),
      })
    }
    try {
      ensureWorktreeDeps(todo, project)
      if (buildConfig) rt.setSessionModelConfig?.(todo.sessionId, buildConfig)
      assertAdhocLaunch(todo, project)
      parkedRuns.delete(todo.id)
      const resumeDispatchId = nextDispatchId()
      const resumeConfigId = buildConfig?.id || todo.activeConfigId
      const resumeTriedConfigs = mergeTriedConfigIds([], resumeConfigId)
      // #364 The plan as it stands goes with every turn. `instructions` stays without it: a restart sends them through
      // buildWorkerPrompt, which adds the plan of that moment.
      const runRes = rt.run(todo.sessionId, `${prompt}\n\n${buildAgentTodosPromptBlock(todo.agentTodos)}`, {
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
          ...(autoRework ? { autoRework: true, ...(autoReworkMeta ? { autoReworkMeta } : {}) } : {}),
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
        ...(autoRework ? { autoRework: true, ...(autoReworkMeta ? { autoReworkMeta } : {}) } : {}),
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
    const isAutoReworkItem = Boolean(item?.resume?.autoRework)
    const autoReworkMeta = item?.resume?.autoReworkMeta || null
    if (isAutoReworkItem) {
      if (reservingBuilds.has(todo.id)) return { queued: false, alreadyRunning: true, todo }
      reservingBuilds.add(todo.id)
      let guard
      try {
        // #623: re-verify the unified auto-rework guard right before dequeue launch (concurrency slot release,
        // memory pressure recovery, quota pause lift, startup recovery, or autonomy drain).
        guard = await checkAutoReworkGuard({
          todoId: todo.id,
          allowedPhases: ['queued', 'review'],
          expectedReworkCount: autoReworkMeta?.expectedReworkCount ?? null,
          expectedReviewedAt: autoReworkMeta?.expectedReviewedAt ?? null,
          reviewSummary: autoReworkMeta?.reviewSummary || '',
          ignoreOwnQueue: true,
          requireSession: false,
        })
      } finally {
        reservingBuilds.delete(todo.id)
      }
      if (shuttingDown) return { queued: false, cancelled: true }
      if (!guard.eligible) {
        return parkBlockedAutoRework(guard, {
          sourceLabel: '并发槽位/排队恢复',
          reviewSummary: autoReworkMeta?.reviewSummary || '',
        })
      }
      if (memoryGuard?.holding()) {
        memoryHold.showBuild(todo.id)
        return { queued: true, memoryHeld: true, todo: db.getTodo(todo.id) }
      }
      if (!hasBuildSlot(todo.id, { ignoreQueuedRow: true })) {
        return { queued: true, todo: db.getTodo(todo.id) }
      }
      const latestQueued = db.getTodoQueueItem(todo.id)
      const latestTodo = db.getTodo(todo.id)
      if (!latestQueued?.resume?.autoRework || !latestTodo || !['queued', 'review'].includes(latestTodo.phase) || isCardBusy(todo.id)) {
        return { queued: false, cancelled: true, todo: latestTodo }
      }
      todo = latestTodo
    }
    const project = executionProject(todo, { resume: true })
    const { config: buildConfig } = resolveTodoBuildConfig(todo, project)
    const rt = ensureRuntimeAvailable()
    const prompt = queuedInstructionText(item)
    if (!canResumeBuild(todo, project, rt, buildConfig)) {
      db.appendTodoTimeline(todo.id, `原会话已不在，改用新会话执行排队指令（${item.reason || '续跑'}）`)
      return startBuild({
        todoId: todo.id, fresh: true, extraPrompt: prompt, auto: true, fromQueue: true,
        ...(isAutoReworkItem ? { caller: 'kernel', autoRework: true, autoReworkMeta } : {}),
      })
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
      autoRework: isAutoReworkItem,
      autoReworkMeta,
    })
    if (launched?.resumed && launched?.runId) {
      emit('core.todo.build.started', { todo: db.getTodo(todo.id) || updated, sessionId: todo.sessionId, runId: launched.runId, configId: buildConfig?.id || todo.activeConfigId })
    }
    if (launched?.cancelled) return launched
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
  const nextDispatchableQueueItem = (skipTodoIds = null) => dispatchableQueueItems(skipTodoIds).next().value || null

  function* dispatchableQueueItems(skipTodoIds = null) {
    const pausedByAgent = new Map()
    for (const row of db.listTodoQueue()) {
      if (skipTodoIds?.has(row.todoId)) continue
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
      yield row
    }
  }

  // #426 The rows stay where they are. The tick drains again once the host has memory.
  function showQueueWaitsForMemory() {
    for (const { todoId } of dispatchableQueueItems()) if (db.getTodoQueueItem(todoId)) memoryHold.showBuild(todoId)
  }

  async function drainTodoQueue({ handle = null } = {}) {
    if (shuttingDown) return []
    if (memoryGuard && db.listTodoQueue().length) {
      const held = await memoryGuard.check()
      if (shuttingDown) return []
      if (held) {
        showQueueWaitsForMemory()
        return []
      }
    }
    const maxConcurrent = maxConcurrentBuilds()
    const started = []
    const attemptedTodoIds = new Set()
    for (const launch = openDrainHandle(handle); !shuttingDown && !memoryGuard?.holding() && occupiedBuildSlots() < maxConcurrent && !drainHandleEnded(launch);) { // #64 detached launch
      const next = nextDispatchableQueueItem(attemptedTodoIds)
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
        if (res?.quotaPaused || res?.memoryHeld) break
        if (res?.queued || res?.alreadyRunning) {
          attemptedTodoIds.add(todo.id)
          continue
        }
        if (!res?.cancelled) started.push(res)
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
    if (!shuttingDown && memoryGuard?.holding()) showQueueWaitsForMemory() // short of memory again while a card started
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
  async function runIndependentReview({
    todoId,
    reviewerAgentId = '',
    caller = 'user',
    configId = '',
    explicitConfig = false,
    triedConfigIds = [],
    autoReview = false,
    autoReviewFailover = false,
    autoReviewRecovery = '',
    fromMemoryHold = false,
  }) {
    if (shuttingDown) return { cancelled: true }
    if (memoryGuard) { // #426
      await memoryGuard.check()
      if (shuttingDown) return { cancelled: true }
    }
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

    const autoReviewAllowedPhases = autoReviewRecovery === 'restart_resume'
      ? ['failed', 'review']
      : (autoReviewFailover ? ['review', 'reviewing'] : ['review'])
    if (autoReview) {
      // #623: unified guard before memory-hold AND on delayed recovery (memoryHold / KV restart / failover / restart_resume / heal_reopen).
      const preGuard = await checkAutoReviewGuard({
        todoId: todo.id,
        project,
        allowedPhases: autoReviewAllowedPhases,
      })
      if (shuttingDown) return { cancelled: true }
      if (!preGuard.eligible) {
        if (preGuard.reason === 'queued_followup') return { ok: true, cancelled: true, guardBlocked: true, reason: preGuard.reason, todo: preGuard.todo }
        return parkBlockedAutoReview(preGuard, { fromMemoryHold, autoReviewFailover, autoReviewRecovery })
      }
      todo = preGuard.todo || db.getTodo(todoId)
      if (!todo) throw new Error(`Todo not found: ${todoId}`)
    }

    const revCheck = validateChiefReviewerDispatch({
      project,
      todo,
      requestedReviewerId: reviewerAgentId,
      builderAgentId: todo.agentId || project.ownerAgentId || '',
      caller,
    })
    const reviewer = pickAgentByRole(revCheck.reviewerAgentId || todo.reviewerAgentId || project.reviewerAgentId, 'reviewer', project.accountId)
    if (!reviewer) throw new Error('未找到可用的独立审查官 Agent')
    if (caller === 'chief' || caller === 'kernel') {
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

    const reviewBlocked = () => activeBuilds.has(todo.id) || reservingBuilds.has(todo.id) || activeGates.has(todo.id)
      || inFlightMerges.has(todo.id) || (settlingBuildMeta.has(todo.id) && todo.phase === 'building')
    if (reviewBlocked()) {
      throw Object.assign(new Error('构建或合入尚未结束，请稍后再发起审查'), { status: 409 })
    }
    assertNotCancelling(todo.id)
    // 新请求仍由状态机拒绝非法阶段；只有准备期间失效的请求才静默放弃。
    if (todo.phase !== 'reviewing') transitionPhase(todo.phase, 'START_REVIEW')
    if (memoryGuard?.holding()) {
      // A failed review that starts over on another model waits as well, but not in `reviewing`: without a run the
      // watchdog takes the card for an orphan. Any other phase has to allow a review now, not when memory is back.
      if (todo.phase === 'reviewing' && !activeReviews.has(todo.id)) todo = db.updateTodo(todo.id, { phase: transitionPhase(todo.phase, 'CANCEL') })
      return memoryHold.holdReview(todo, {
        reviewerAgentId, caller, configId, explicitConfig, triedConfigIds,
        ...(autoReview ? { autoReview: true } : {}),
        ...(autoReviewFailover ? { autoReviewFailover: true } : {}),
        ...(autoReviewRecovery ? { autoReviewRecovery } : {}),
      })
    }
    const preparation = beginPreparation(todo.id, 'review')
    reservingReviews.set(todo.id, (reservingReviews.get(todo.id) || 0) + 1)
    let movedToReviewing = false
    try {
    let headSha = ''
    let diffSummary = ''
    let reviewBaseDrift = null
    let snap = null
    const buildDispatch = db.getBuildIntent(todo.id)?.dispatchId
    const priorDispatch = reviewDispatchId(todo)
    if (todo.worktreePath) {
      const committed = await commitWorktreeChanges(todo.worktreePath, `chore(#${todo.number}): checkpoint before review`, {
        repoPath: project.repoPath,
        branchName: todo.branchName || '',
      })
      if (shuttingDown) return { cancelled: true }
      headSha = committed.headSha
      // Re-bootstrap worktree dependencies removed during git commit so the reviewer can run tests/linters.
      ensureWorktreeDeps(todo, project)
      snap = await captureWorktreeSnapshot({
        repoPath: project.repoPath,
        worktreePath: todo.worktreePath,
        baseBranch: todo.baseBranch || project.defaultBranch || 'main',
        baseSha: todo.baseSha,
      })
      if (shuttingDown) return { cancelled: true }
      reviewBaseDrift = snap.baseDrift?.available ? snap.baseDrift : null
      diffSummary = snap.diffs.length
        ? snap.diffs.map(d => `${d.status} ${d.path} (+${d.additions}/-${d.deletions})`).join('\n')
        : '（警告：当前工作树相对于基准分支未检测到代码变更，0 files changed）'
    }

    if (preparation.cancelled) return { cancelled: true, todo: db.getTodo(todo.id) }
    const priorReviewCtx = extractPriorReviewContext(todo)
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

    // 快照和交接都可能基于旧提交。等 Git 返回后再核对卡片，合入拿到卡锁时阶段可能仍是 review。
    const readBinding = () => readReviewBinding(todo.worktreePath, { repoPath: project.repoPath })
    let binding = todo.worktreePath ? await readBinding() : null
    if (shuttingDown) return { cancelled: true }
    const previousReview = activeReviews.get(todo.id)
    // 并发首审仍可接替刚启动的会话。复审交接不能接替后来者，即使两轮审查同一提交。
    const replacing = previousReview && !todo.reviewSessionId && !priorReviewCtx
    const stalePreparation = cur => preparation.cancelled || !cur || reviewBlocked()
      || cur.mergeCommitSha !== todo.mergeCommitSha || cur.worktreePath !== todo.worktreePath
      || cur.sessionId !== todo.sessionId || db.getBuildIntent(todo.id)?.dispatchId !== buildDispatch
      || cur.phase !== (replacing ? 'reviewing' : todo.phase)
      || cur.reviewSessionId !== (replacing ? previousReview.sessionId : todo.reviewSessionId)
      || reviewDispatchId(cur) !== (replacing ? previousReview.dispatchId : priorDispatch)
      || cur.reviewSha !== todo.reviewSha || cur.review?.headSha !== todo.review?.headSha
      || cur.testGate?.headSha !== todo.testGate?.headSha || (binding && binding.headSha !== headSha)
    let baseReviewTodo = db.getTodo(todo.id)
    if (stalePreparation(baseReviewTodo)) return { cancelled: true, todo: baseReviewTodo }
    if (previousReview) {
      await stopReviewForReplacement(todo.id, previousReview)
      if (preparation.cancelled) return { cancelled: true }
      if (todo.worktreePath) binding = await readBinding()
      if (shuttingDown) return { cancelled: true }
      baseReviewTodo = db.getTodo(todo.id)
      if (stalePreparation(baseReviewTodo) || activeReviews.has(todo.id)) return { cancelled: true, todo: baseReviewTodo }
    }
    if (autoReview) {
      // #623: re-verify the unified guard after async git snapshot/binding before mutating phase or closing cards.
      const liveBindingWithUi = binding ? await attachUiChangeSinceConfirm(baseReviewTodo, project, binding) : null
      if (shuttingDown || preparation.cancelled) return { cancelled: true, todo: db.getTodo(todo.id) }
      const postGitGuard = await checkAutoReviewGuard({
        todoId: baseReviewTodo.id,
        project,
        liveBinding: liveBindingWithUi,
        baseDrift: reviewBaseDrift,
        allowedPhases: autoReviewAllowedPhases,
      })
      if (shuttingDown || preparation.cancelled) return { cancelled: true, todo: db.getTodo(todo.id) }
      if (!postGitGuard.eligible) {
        if (postGitGuard.reason === 'queued_followup') return { ok: true, cancelled: true, guardBlocked: true, reason: postGitGuard.reason, todo: postGitGuard.todo }
        return parkBlockedAutoReview(postGitGuard, { fromMemoryHold, autoReviewFailover, autoReviewRecovery, baseDrift: reviewBaseDrift })
      }
      baseReviewTodo = postGitGuard.todo || db.getTodo(todo.id)
      if (stalePreparation(baseReviewTodo) || activeReviews.has(todo.id)) return { cancelled: true, todo: baseReviewTodo }
    }
    // 从最后一次核对到登记会话不再让出事件循环，阶段和时间线均取自最新卡片。
    const nextPhase = baseReviewTodo.phase === 'reviewing'
      ? 'reviewing'
      : transitionPhase(baseReviewTodo.phase, 'START_REVIEW')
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
    assertAgent(db, reviewer, pick.config)
    const reviewPickNote = describeStartPick(pick, agentCooldownMs(reviewer))
    const reviewStartPick = (pick.reason || pick.crossFamily || pick.quota) ? summarizeStartPick(pick, reviewPickNote) : null
    const reviewPinned = Boolean(explicitConfig && configId && pick.config.id === configId)
    const reviewRoutingMeta = {
      reason: pick.reason || '',
      note: reviewPickNote,
      configId: pick.config.id,
      preferredConfigId: pick.preferred?.id || '',
      buildFamily: buildModelInfo?.family || '',
      reviewerFamily: detectModelFamily(pick.config),
      ...(pick.crossFamily ? { crossFamily: { ...pick.crossFamily } } : {}),
      ...(pick.quota ? { quota: { providerId: pick.quota.providerId || '', label: pick.quota.label || '', resetAt: Number(pick.quota.resetAt || 0) } } : {}),
      // #310 stable facts for the review routing notice (UI): the switch at start, the agent's first config, whether
      // the config was pinned by the caller and whether that pin came from a failover round, and the model names.
      crossFamilyReview: crossFamilyReviewEnabled(reviewer),
      primaryConfigId: pick.configs?.[0]?.id || '',
      ...(reviewPinned ? { explicit: true } : {}),
      ...(reviewPinned && Array.isArray(triedConfigIds) && triedConfigIds.length ? { failover: true } : {}),
      buildModel: buildModelInfo?.model || '',
      reviewerModel: pick.config.model || '',
    }
    const { note: _reviewRoutingNote, ...reviewRoutingFacts } = reviewRoutingMeta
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
      ...(migration ? {agentId:reviewer.id} : {}),
      readOnly: isReadOnlyAgent(reviewer, pick.config, 'reviewer'),
    })

    const staleReviewSids = new Set([
      todo.reviewSessionId,
      baseReviewTodo.reviewSessionId,
      previousReview?.sessionId,
    ].filter(sid => sid && sid !== session.id))

    const updated = db.updateTodo(todo.id, {
      phase: nextPhase,
      ...(snap ? { diffs: snap.diffs, diffStat: snap.diffStat } : {}),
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
        {
          at: Date.now(),
          reviewDispatchId: preparation.dispatchId,
          event: `启动独立审查：${reviewer.name} / ${formatConfigLabel(pick.config, pick.index)}`,
          kind: 'review.start',
          routing: reviewRoutingFacts,
          ...(autoReview ? { autoReview: true } : {}),
        },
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
    settleLeftGate(todo.id, { via: 'start_review', actor: caller })
    for (const staleSid of staleReviewSids) retireCardSession(staleSid, rt)

    const prompt = buildReviewPrompt({
      todo: updated,
      project,
      agent: reviewer,
      memoryHome: collectRelevantMemories({ projectId: project.id, agentId: reviewer.id, purpose: 'review', todoId: todo.id, task: memoryTaskContext({ todo: updated }) }),
      documentIndex: collectRelevantDocuments({ projectId: project.id, topicId: todo.topicId, todoId: todo.id, purpose: 'review' }),
      diffSummary,
      testGate: updated.testGate,
      headSha,
      baseDrift: reviewBaseDrift,
      reviewHandoff,
      routingNote: reviewPickNote,
    })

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
        ...(autoReview ? { autoReview: true } : {}),
      },
    })
    const runId = String(runResult?.run_id || '')
    activeReviews.set(todo.id, {
      runId,
      sessionId: session.id,
      agentId: reviewer.id,
      configId: pick.config.id,
      ...(autoReview ? { autoReview: true } : {}),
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
  async function lockTodoFinalization(input) {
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
      throw Object.assign(new Error('该任务卡正在合入主分支，请勿重复提交'), { status: 409, mergeInFlight: true })
    }
    assertNotCancelling(todo.id)
    inFlightMerges.add(todo.id)
    return todo
  }

  async function withTodoFinalization(input, finish) {
    const todo = await lockTodoFinalization(input)
    try {
      return await finish(todo, input)
    } finally {
      inFlightMerges.delete(todo.id)
      if (!shuttingDown && db.listTodoQueue().length > 0) await drainTodoQueue().catch(() => {})
    }
  }

  function writeProgress(todoId, text) {
    const { id, number, progress, progressUpdatedAt, updatedAt } = db.setTodoProgress(todoId, { progress: text, progressUpdatedAt: clock() })
    emit('core.todo.progress', { todoId: id, number, progress, progressUpdatedAt, updatedAt })
  }

  // #365 A card's place in the merge queue, in its progress line: the board, the drawer and the Chief's brief show it.
  function showMergePlace(todoId, text) {
    if (shuttingDown) return // the places are drawn again at the next start
    try {
      const cur = db.getTodo(todoId)
      if (!cur || isTerminalPhase(cur.phase) || (text ? cur.progress === text : !MERGE_PLACE_RE.test(cur.progress || ''))) return
      writeProgress(todoId, text)
    } catch (err) {
      log?.warn?.('[core] merge place not shown', { todoId, error: String(err?.message || err) })
    }
  }

  // The deploy redline and UI confirmation as the current records have them. The card counts as being in review although
  // a full gate keeps it in `merging`.
  function readHumanGates(todo, { liveBinding = null, baseDrift = null } = {}) {
    const { deployPending, uiConfirmPending } = buildHostDeliverySnapshotSync({ ...todo, phase: 'review' }, { liveBinding, baseDrift }).deliveryState
    return { deployPending, uiConfirmPending, autoMergeAfterReview: Boolean(db.getProject(todo.projectId)?.autoMergeAfterReview) }
  }

  const refusalError = ({ message, humanGate }) => Object.assign(new Error(message), humanGate ? { humanGate } : {})

  // What a refused merge leaves behind. Without a valid review the Chief gets a timeline entry, and the user is asked
  // to confirm exactly this commit; that question belongs to the first pass, not to a review lost during a full gate.
  async function refuseMerge(todo, verdict, { headSha, gating, byUser }) {
    const [reason] = verdict.reasons
    if (reason.unreviewed && gating) return new Error('独立审查结论在合入期间失效，拒绝合入，请重新审查')
    if (reason.unreviewed && !byUser) {
      db.appendTodoTimeline(todo.id, '合入未执行：该代码卡尚未通过独立审查（APPROVED），按安全阀（confirmUnreviewedMerge）总管不得直接合入，请先 run_review 或调用 ask_user 请用户确认')
    } else if (reason.unreviewed) {
      db.updateTodo(todo.id, {
        unreviewedMergeAskSha: headSha,
        timeline: [...db.getTodo(todo.id).timeline, { at: clock(), event: `尚未通过独立审查（HEAD ${headSha.slice(0, 12)}），等待用户再次确认未审合入` }],
      })
      try {
        await syncTodoDeliveryCard(todo.id, { trigger: 'unreviewed_merge_confirm' })
      } catch (syncErr) {
        log?.warn?.('[core] unreviewed merge delivery card sync skipped', { todoId: todo.id, error: String(syncErr?.message || syncErr) })
      }
    }
    return refusalError(reason)
  }

  // #60 type guard: a workspace project has no branch to merge; it always takes the completion path.
  const landsBranch = (todo, project) => Boolean(isMergeRequiredTodo(todo, project) && todo.worktreePath && todo.branchName && project.repoPath)

  function assertNotInMergeQueue(todoId) {
    const found = mergeQueue.find(todoId)
    if (!found) return
    // A place drawn for a commit that is no longer the reviewed one gives way to the new request.
    if (!found.running && found.ticket.headSha !== String(db.getTodo(todoId)?.reviewSha || '')) {
      mergeQueue.leave(todoId, '审查绑定的提交已变化，已按新的合入请求重新排队')
      return
    }
    throw Object.assign(
      new Error(found.running ? '该任务卡正在合入主分支，请勿重复提交' : `该任务卡已在合入队列第 ${found.position} 位，轮到后自动合入，请勿重复提交`),
      { status: 409, mergeInFlight: true },
    )
  }

  // #365 The one way to a merge, for auto-merges, the Chief and the user alike: take a place in the repository's queue
  // and merge when it comes up. The card is not locked while it waits; it can still be stopped or sent back.
  async function mergeBuild(input) {
    const todo = db.getTodo(input.todoId)
    assertTask(db, todo)
    const project = todo && db.getProject(todo.projectId)
    if (!project || !landsBranch(todo, project)) return withTodoFinalization(input, mergeBuildLocked)
    const repoKey = canonicalRepoKey(project.repoPath)
    const claim = { queuedAt: Number(input.queuedAt) || clock(), judged: false, confirmSha: '', confirmNote: '' }
    assertNotInMergeQueue(todo.id)
    const queueing = mergeQueue.isBusy(repoKey) && !input.autoMerged
    // #367 A merge train that is about to leave waits for the cards on their way into the line.
    const arrived = queueing ? mergeQueue.announce(repoKey) : () => {}
    let merge
    try {
      if (queueing) {
        // What would refuse the merge now is said now, not when the card's turn comes.
        await withTodoFinalization(input, async cur => {
          const { headSha } = await judgeMerge(cur, input, claim)
          db.appendTodoTimeline(cur.id, '已进入合入队列，轮到后自动核对并合入', {
            kind: 'merge.queued', ...mergeTicket({ ...input, ...claim, headSha, unreviewed: Boolean(claim.confirmSha) }),
          })
        }).catch(async err => {
          if (err.humanGate && !shuttingDown) await syncTodoDeliveryCard(todo.id, { trigger: 'human_gate_pending' }).catch(() => {})
          throw err
        })
        assertNotInMergeQueue(todo.id)
        input.onHold?.()
      }
      const { phase, reviewSha } = db.getTodo(todo.id) || todo
      merge = mergeQueue.join({
        repoKey, todoId: todo.id, number: todo.number, queuedAt: claim.queuedAt, headSha: String(reviewSha || ''),
        wanted: () => {
          if (shuttingDown) return true // its mark stays, so the next start puts it back in line
          const cur = db.getTodo(todo.id)
          return cur?.phase === phase && String(cur.reviewSha || '') === String(reviewSha || '')
        },
        turn: async () => {
          if (shuttingDown) throw leftQueueError('内核正在停止，重启后继续排队合入')
          return withTodoFinalization(input, (cur, opts) => mergeBuildLocked(cur, opts, claim))
        },
        merge: { input, claim },
      })
    } finally {
      arrived()
    }
    return merge.catch(err => {
      if (!input.autoMerged || err.leftQueue) closeQueueMark(todo.id, err)
      throw err
    })
  }

  // The queue mark of a merge that ended without a result must not bring that merge back after a restart. (A refused
  // auto-merge writes its own, see executeApprovedAutoMerge.)
  function closeQueueMark(todoId, err) {
    const cur = shuttingDown ? null : db.getTodo(todoId)
    if (!cur || isTerminalPhase(cur.phase) || !['merge.queued', 'merge.interrupted'].includes(lastMergeMark(cur.timeline)?.kind)) return
    db.appendTodoTimeline(todoId, `未合入，已退出合入队列：${String(err?.message || err)}`, {
      kind: 'merge.stopped', ...(err?.mergeCancelled ? { cancelled: true } : {}),
    })
  }

  // A merge asked for by a Chief turn or a user click. A full gate usually outlasts both: a tool call may hold its
  // turn for RUN_TIMEOUT_MS, a browser gives up on the request. So the caller waits `waitMs` at most, a user
  // (`waitForGate: false`) only until the full gate starts or the card has to queue. The merge then carries on alone;
  // its outcome shows on the board and comes back to the topic as a wake.
  async function dispatchMerge(input, { waitMs = RUN_TIMEOUT_MS * 3 / 4, waitForGate = true } = {}) {
    let waiting = true
    let timer = null
    let stopWaiting = null
    const elapsed = new Promise(resolvePromise => { stopWaiting = () => resolvePromise(true) })
    timer = setTimeout(stopWaiting, waitMs)
    const merge = mergeBuild({ ...input, callerWaiting: () => waiting, onHold: waitForGate ? null : stopWaiting })
    try {
      if (await Promise.race([merge.then(() => false), elapsed]) === false) return await merge
    } finally {
      clearTimeout(timer)
    }
    waiting = false
    merge.catch(err => reportDetachedMerge(input, err))
    const queued = mergeQueue.find(input.todoId)
    const state = queued && !queued.running ? `已进入合入队列第 ${queued.position} 位（共 ${queued.size} 张），轮到后内核跑全量测试并自动合入` : '合入前的全量测试门禁仍在运行，全量通过后内核自动合入'
    return { ok: true, mergePending: true, note: `${state}。请结束本轮，结果会自动唤醒你，勿重复调用 merge_build`, todo: db.getTodo(input.todoId) }
  }

  // The failure of a merge whose caller is gone.
  async function reportDetachedMerge(input, err) {
    if (shuttingDown) return
    try {
      const cur = db.getTodo(input.todoId)
      // failed cards were woken where they failed; a cancelled merge is somebody's decision
      if (cur?.phase === 'review' && !err.mergeCancelled) {
        // the click that asked for this merge has already settled its delivery card
        await syncTodoDeliveryCard(cur.id, { trigger: 'merge_stopped' }).catch(() => {})
        await wakeManagingTopic(cur, 'review_approved', `合入未完成：${String(err?.message || err)}`)
      } else if (input.caller === 'user' && pendingMergeFailure(cur)) {
        await syncTodoDeliveryCard(cur.id, { trigger: 'merge_failed' }).catch(() => {})
      }
    } catch (wakeErr) {
      log?.warn?.('[core] detached merge wake failed', { todoId: input.todoId, error: String(wakeErr?.message || wakeErr) })
    }
  }

  // A merge that goes on without a caller: one the Chief or the user had asked for before a restart.
  const mergeDetached = input => mergeBuild({ ...input, callerWaiting: () => false }).catch(err => reportDetachedMerge(input, err))

  // #331 The one guard of every merge path. The user, the Chief and Git go on while a card waits or its tests run, so
  // nothing read before counts afterwards: each pass reads commit, base tip, review, project settings and human gates
  // again and acts on mergeEligibility alone. All reading that has to wait happens here; judgeMergeFacts then judges in
  // one go, so what is judged is what is true when the caller goes on.
  // With `plan` the merge commit that would land is built as well, on top of `onto`, the candidate of the card that lands
  // right before this one (#367). `previous` is the candidate of the last pass, still the one to land while nothing
  // below it has moved.
  async function readMergeFacts(todo, { commitMessage = '' }, { plan = false, previous = null, onto = null } = {}) {
    const project = db.getProject(todo.projectId)
    const baseBranch = todo.baseBranch || project.defaultBranch || 'main'
    const binding = await attachUiChangeSinceConfirm(todo, project, await readReviewBinding(todo.worktreePath, { repoPath: project.repoPath }))
    const headSha = binding?.headSha || ''
    const drift = await readTodoBaseDrift(todo, project, { preview: !plan })
    let baseTip = await readBranchTip(project.repoPath, baseBranch)
    let candidate = null
    let planError = null
    if (plan && headSha) {
      const below = onto || { sha: baseTip, baseSha: baseTip }
      const stands = previous?.headSha === headSha && previous.parentSha === below.sha && previous.baseSha === below.baseSha
      try {
        candidate = stands ? previous : await buildMergeCandidate({
          repoPath: project.repoPath, baseBranch, branchName: todo.branchName, headSha, onto,
          commitMessage: commitMessage || `feat(#${todo.number}): ${todo.title}`,
        })
        baseTip = candidate.baseSha
      } catch (err) {
        planError = err
      }
    }
    // The project command may change before the train is judged. Bind the scripts to the tree, not to that command.
    const scripts = candidate
      ? parseTestScripts(await readTreePackageJson(project.repoPath, candidate.tree))
      : !plan && drift?.baseTipSha === baseTip ? scriptsForPreview(todo, project, binding, drift) : null
    const manifestRequired = await isManifestRequired(project.repoPath, candidate?.tree || headSha, baseTip)
    return { baseBranch, binding, headSha, drift, baseTip, candidate, scripts, manifestRequired, planError }
  }

  // `claim.confirmSha` is the user's go-ahead for a commit without a valid review, taken by the first pass, when they
  // asked, and for that commit only. The landing tree and scripts always come from the same (last) car.
  function judgeMergeFacts(todo, { caller = 'chief', autoMerged = false, force = false, confirmUnreviewed = false }, claim, facts, landing = facts) {
    const { binding, headSha, drift, baseBranch, baseTip, candidate } = facts
    const byUser = caller === 'user' && !autoMerged
    todo = db.getTodo(todo.id) || todo
    const project = db.getProject(todo.projectId)
    const confirmSetting = db.getSettings().confirmUnreviewedMerge !== false
    if (!claim.judged && byUser && (!confirmSetting || force === true || confirmUnreviewed || todo.unreviewedMergeAskSha === headSha)) {
      claim.confirmSha = headSha
    }
    claim.judged = true
    const verdict = mergeEligibility({
      gate: todo.testGate, testCommand: project.testCommand, headSha, clean: Boolean(binding?.clean), dirtyCount: binding?.dirtyCount,
      baseBranch, baseTip, candidate: candidate && { ...candidate, tree: landing.candidate.tree }, scripts: landing.scripts,
      manifestRequired: landing.manifestRequired, review: todo.review, reviewSha: todo.reviewSha, unreviewedConfirmSha: claim.confirmSha,
      // a user who merges a deploy card by hand has released it
      ...(byUser ? {} : readHumanGates(todo, { liveBinding: binding, baseDrift: drift })),
      caller, autoMerged,
    })
    const owed = verdict.reasons.find(reason => reason.fullRun)
    const stuck = owed && verdict.reasonCode !== 'gate_failed' && todo.phase !== 'merging' && !canTransition(todo.phase, 'START_MERGE')
      ? Object.assign(new Error(`#${todo.number} ${owed.message}，当前阶段 ${todo.phase} 不能合入或重跑门禁`), { status: 409 })
      : null
    if (!stuck && (verdict.ok || verdict.needsFullRun)) {
      // A confirmation the review made unnecessary does not outlive that review.
      if (!verdict.unreviewed) claim.confirmSha = ''
      else if (!claim.confirmNote) {
        claim.confirmNote = confirmSetting
          ? `用户已确认合入未审查分支（HEAD ${headSha.slice(0, 12)}）`
          : `无独立审查快照（HEAD ${headSha.slice(0, 12)}），按工作台设置（confirmUnreviewedMerge=false）放行合入`
      }
    }
    return { todo, project, headSha, drift, verdict, stuck }
  }

  // Throws what stands against a judged merge, with everything a refusal leaves behind.
  async function assertMergeable(pass, { caller = 'chief', autoMerged = false }, { gating = false } = {}) {
    if (pass.stuck) throw pass.stuck
    const { todo, verdict, headSha } = pass
    if (!verdict.ok && !verdict.needsFullRun) throw await refuseMerge(todo, verdict, { headSha, gating, byUser: caller === 'user' && !autoMerged })
    return pass
  }

  const judgeMerge = async (todo, input, claim) => assertMergeable(judgeMergeFacts(todo, input, claim, await readMergeFacts(todo, input)), input)

  // One card has landed: settle it, tell its topic, and return what its caller gets.
  async function settleMerged({ todo, input, pass, facts }, mergeRes) {
    const { acceptanceResults = [], caller = 'chief', callerSessionId = '', autoMerged = false, callerWaiting = () => true } = input
    const { drift } = facts
    const mergedSkills = await skillsChangedBetween(pass.project.repoPath, facts.candidate.parentSha, mergeRes.mergeCommitSha)
    const { settled, skillsLine } = settleMergedBranch({ todo, mergeRes, mergedSkills, acceptanceResults, caller, callerSessionId, autoMerged })
    const result = { ok: true, merge: mergeRes, mergedSkills, ...(drift ? { baseDrift: drift } : {}) }
    if (settled?.deferred) return { ...result, deferred: true, settlementPending: true, todo: db.getTodo(todo.id) || todo }
    const finished = settled?.todo || db.getTodo(todo.id)
    if (settled?.applied && finished) {
      const watchTopicId = db.getTodoWatch(finished.id)?.topicId || finished.topicId
      const activeTopic = watchTopicId ? activeTopicRuns.get(watchTopicId) : null
      // A caller that stopped waiting (dispatchMerge) has not seen this result, so its turn must not absorb the wake.
      const originRunId = (callerWaiting() && callerSessionId && activeTopic && activeTopic.sessionId === callerSessionId) ? activeTopic.runId : ''
      await wakeManagingTopic(finished, 'merged', mergedDetail(mergeRes, skillsLine), { originRunId })
    }
    return { ...result, todo: finished }
  }

  async function mergeBuildLocked(todo, input, claim = null) {
    const { acceptanceResults = [], force = false, caller = 'chief', autoMerged = false } = input
    const project = db.getProject(todo.projectId)
    if (!project) throw new Error(`Project not found: ${todo.projectId}`)

    if (isDeployKind(todo.kind) && project.requireHumanForDeploy !== false && caller !== 'user' && !todo.deployApprovedAt) {
      throw new Error('部署类任务必须由用户放行（部署红线）：总管不得直接合入或关闭')
    }

    const isMergeRequired = isMergeRequiredTodo(todo, project)
    if (claim && landsBranch(todo, project)) {
      try {
        return await mergeTrain.run({ todo, input, claim, repoKey: canonicalRepoKey(project.repoPath) })
      } catch (err) {
        if (err.humanGate && !shuttingDown) await syncTodoDeliveryCard(todo.id, { trigger: 'human_gate_pending' }).catch(() => {})
        throw err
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
    if (caller !== 'user' || autoMerged) {
      const [humanGate] = judgeHumanGates({ ...readHumanGates(todo), autoMerged })
      if (humanGate) throw refusalError(humanGate)
    }
    return settleNonGitCompletion({ todo, project, acceptanceResults, caller, autoMerged })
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
      // #331 a failed stage-2 run gives way to the stage-1 record it replaced, so the next merge runs the full gate again
      ...(failedMergeGate(todo.testGate) ? { testGate: todo.testGate.preReview } : {}),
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

  const {
    assertCardEvidenceScope,
    discoverCardAutoVisualImages,
    uiDiffDigest,
    uiEvidenceDigest,
    clearPendingUiConfirmation,
    reusableUiConfirmation,
    attachUiChangeSinceConfirm,
    enrichCardForRead,
    buildHostDeliverySnapshotSync,
    buildHostDeliverySnapshotForTodo,
    getDeliverySnapshot,
    listCards,
    getCard,
  } = createCardViews({ db, dataDir, clock, readTodoBaseDrift, scriptsForPreview, manifestForPreview, isSqliteLockError })

  const {
    createCard,
    createQuestionCardSync,
    syncTodoDeliveryCardWithSnapshot,
    syncTodoDeliveryCard,
    createAutoMergedSummaryCardSync,
    createAutoMergedSummaryCard,
    syncTodoPlanCardSync,
    syncTodoPlanCard,
  } = createCardWriters({
    db,
    clock,
    emit,
    assertCardEvidenceScope,
    discoverCardAutoVisualImages,
    enrichCardForRead,
    buildHostDeliverySnapshotSync,
    buildHostDeliverySnapshotForTodo,
  })

  /**
   * Automatically settles open/put_aside cards belonging to a todo when a legacy or card action
   * supersedes them (skips cards currently inside `inFlightCardTransitions` so `resolveCard` finishes cleanly).
   */
  function settleSupersededCardsForTodo(todoId, {
    kinds = ['delivery', 'plan', 'decision'],
    via = 'superseded',
    actor = 'system',
    onlyDeployPending = false,
    cardIds = null, // only these cards of the task
    eventsToEmit = null,
  } = {}) {
    const tid = String(todoId || '').trim()
    if (!tid) return []
    const kindSet = new Set(Array.isArray(kinds) ? kinds : [kinds])
    const active = cardIds
      ? cardIds.map(id => db.getCard(id)).filter(c => c?.todoId === tid && (c.status === 'open' || c.status === 'put_aside'))
      : db.listCards({ todoId: tid, includeClosed: false, limit: 50 }).cards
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

  // #350 The task went back to work or to a review, so the gate its card asked about is gone. Only cards the kernel
  // wrote; the deploy redline and the UI confirmation outlive a new run.
  function settleLeftGate(todoId, { via, actor = 'system' }) {
    const left = db.listCards({ todoId, kind: 'delivery', includeClosed: false, limit: 50 }).cards.filter(({ authorRole, facts }) => (
      authorRole === 'system' && !facts?.deliveryState?.deployPending && !facts?.deliveryState?.uiConfirmPending
    ))
    if (left.length) settleSupersededCardsForTodo(todoId, { kinds: ['delivery'], cardIds: left.map(c => c.id), via, actor })
  }

  // The card that offers this gate: its declared actions, or (none declared) whatever the live facts allow.
  function cardOffersGate(card, gate) {
    if (!card.actions?.length) return true
    const wanted = { deploy: ['approve_deploy'], ui: ['confirm_ui', 'approve_merge', 'complete'], complete: ['complete'] }[gate] || ['approve_merge']
    return card.actions.some(a => wanted.includes(a.id))
  }

  /**
   * #350 The way from a task to the card that decides its current gate. Reuses the active card, writes one when the
   * gate has none, and never makes a second one. `card: null`: nothing waits for the user right now.
   */
  async function openGateCard({ todoId = '' } = {}) {
    const tid = String(todoId || '').trim()
    for (let attempt = 0; ; attempt += 1) {
      const todo = db.getTodo(tid)
      if (!todo) throw Object.assign(new Error(`Todo not found: ${tid}`), { status: 404 })
      const project = db.getProject(todo.projectId)
      const gate = resolveUserGate({ todo, project })
      if (!gate) return { ok: true, gate, card: null, created: false }
      if (gate === 'question' || gate === 'plan') {
        const kind = gate === 'plan' ? 'plan' : 'decision'
        const active = db.findActiveCard({ todoId: tid, kind })
        const made = !active && gate === 'plan' ? syncTodoPlanCardSync(tid, { trigger: 'gate_opened' }) : null
        return { ok: true, gate, card: active ? enrichCardForRead(active) : made?.card || null, created: Boolean(made?.card) }
      }
      const existing = db.findActiveCard({ todoId: tid, kind: 'delivery' })
      if (existing && existing.authorRole !== 'system' && cardOffersGate(existing, gate)) {
        return { ok: true, gate, card: enrichCardForRead(existing), created: false }
      }
      const snapshot = await buildHostDeliverySnapshotForTodo(todo)
      // Reading Git takes a moment. The card must not describe a gate the task has left meanwhile.
      if (db.getTodo(tid)?.updatedAt !== todo.updatedAt) {
        if (attempt < 3) continue
        throw Object.assign(new Error('任务状态已变化，请刷新后重试'), { status: 409 })
      }
      const liveGate = resolveDeliveryGate({ todo, snapshot, onDemand: true })
      const synced = await syncTodoDeliveryCard(tid, { trigger: 'gate_opened', snapshot, onDemand: true })
      return { ok: true, gate: liveGate, card: synced?.card || null, created: Boolean(synced?.card && !synced.revised && !synced.unchanged) }
    }
  }

  // #350 A page must not approve a gate past its card: the user would decide without its content, and the audit would
  // call the card superseded. Only user RPCs ask; resolve-card, the Chief's tools and the kernel call the functions.
  function assertGateHasNoCard(todoId, kind) {
    const card = db.findActiveCard({ todoId: String(todoId || ''), kind })
    if (card) throw cardGatePendingError(card)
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
        const candidate = pickAgentByRole(todo.reviewerAgentId || project?.reviewerAgentId, 'reviewer', project?.accountId)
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
            ...(migration ? {agentId:reviewer.id} : {}),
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

  // `topic.waiting` and the waiting fields of the brief show one card. Closing another card of the topic leaves them
  // alone while the card they show is still unanswered.
  function clearTopicWaitingFor(card) {
    const topic = db.getTopic(card.topicId)
    if (!topic) return null
    const shownId = String(topic.waiting?.cardId || '')
    const shown = shownId && shownId !== card.id ? db.getCard(shownId) : null
    if (shown && (shown.status === 'open' || shown.status === 'put_aside')) return topic
    const patch = { waiting: null }
    const { brief } = topic
    if (brief && (brief.waitingOnYou || brief.waitingTitle || brief.waitingRecommendation || brief.waitingOptions?.length)) {
      patch.brief = { ...brief, waitingTitle: '', waitingOnYou: '', waitingRecommendation: '', waitingOptions: [] }
    }
    const updated = db.updateTopic(topic.id, patch)
    emit('core.topic.updated', { topicId: topic.id })
    return updated
  }

  // Sends the answer stored on a resolved topic card to its topic. A failed send is recorded on the card, so the Wish
  // Desk can offer it again (also after a reload) without deciding twice.
  async function deliverCardReply(card) {
    try {
      await sendTopicMessage({
        topicId: card.topicId,
        content: `用户决策卡「${card.title}」已拍板：\n${card.resolution.formattedText}`,
        replyToWaiting: true,
      })
    } catch (err) {
      const error = String(err?.message || err)
      log?.warn?.('[core] card reply not delivered to its topic', { cardId: card.id, topicId: card.topicId, error })
      return { delivered: false, error, card: db.setCardReplyDelivered(card.id, false, { error }) }
    }
    return {
      delivered: true,
      card: card.resolution.replyDelivered === false ? db.setCardReplyDelivered(card.id, true) : card,
    }
  }

  async function resendCardReply({ cardId = '', id = '', caller = '' } = {}) {
    assertCardUserActor(caller, '重发答复')
    const cid = String(cardId || id || '').trim()
    return withCardTransitionLock(cid, async () => {
      const card = db.getCard(cid)
      if (!card) throw cardNotFoundError(cid)
      const { replyDelivered } = card.resolution || {}
      if (replyDelivered === undefined) throw cardSchemaError('这张卡没有待重发的答复')
      const reply = replyDelivered ? { delivered: true, card } : await deliverCardReply(card)
      const enriched = enrichCardForRead(reply.card)
      if (!replyDelivered) emit('core.card.updated', { card: enriched, action: 'reply_resent' })
      return { ok: true, card: enriched, replyDelivered: reply.delivered, ...(reply.error ? { replyError: reply.error } : {}) }
    })
  }

  // #370 Files a handled card away, or brings it back. A card that still waits for the user is refused.
  async function setCardArchived({ cardId = '', id = '', archived, caller = '' } = {}) {
    assertCardUserActor(caller, archived ? '归档卡片' : '恢复已归档的卡片')
    const cid = String(cardId || id || '').trim()
    if (!cid) throw cardSchemaError('缺少 cardId')
    const { card, unchanged } = db.setCardArchived(cid, archived, { at: clock() })
    const enriched = enrichCardForRead(card)
    if (!unchanged) emit('core.card.updated', { card: enriched, action: archived ? 'archived' : 'unarchived' })
    return { ok: true, card: enriched, unchanged }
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
            delete declinedQuestion.uiConfirmOffer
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
        updatedTopic = clearTopicWaitingFor(card)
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

  function pickReviewerForAutoReview(todo, project) {
    const reviewer = pickAgentByRole(todo?.reviewerAgentId || project?.reviewerAgentId, 'reviewer', project?.accountId)
    if (!reviewer || reviewer.role !== 'reviewer') return null
    if (todo?.agentId && reviewer.id === todo.agentId) return null
    return reviewer
  }

  // #623: Shared guards for autoReviewAfterGate & autoReworkOnChangesRequested. Every entry AND every
  // delayed/resumed launch path (memory-hold recovery, concurrency dequeue, review failover, startBuild fallback)
  // calls these exact functions so active decision/plan cards (open + put_aside), uiConfirmPending, deploy redline,
  // testGate.passed, reworkLimit, and project toggles can never be bypassed across asynchronous waits.
  const hasActiveDecisionOrPlanCard = todoId => Boolean(
    db.findActiveCard({ todoId, kind: 'decision' }) || db.findActiveCard({ todoId, kind: 'plan' }),
  )

  function formatAutoGuardReason(reason) {
    const map = {
      pending_decision: '存在未裁决或暂搁的决策/方案卡',
      ui_confirm_pending: '存在待人工确认的 UI 改动',
      deploy_pending: '受部署人工红线保护',
      gate_not_passed: '测试门禁未通过或未执行',
      disabled: '项目已关闭自动直通开关',
      at_max_auto_reworks: '已达自动返工上限',
      consecutive_rework_ceiling: '已达连续自动返工上限（第 3 次须总管换策略）',
      empty_feedback: '审查意见缺少具体必改项',
      phase_changed: '任务阶段已变化',
      verdict_changed: '审查结论已变化',
      rework_count_changed: '返工计数已变化',
      review_changed: '审查记录已变化',
      snapshot_unavailable: '交付快照不可读',
      no_runtime: '运行时未就绪',
      no_session: '缺少可续跑会话',
    }
    return map[reason] || String(reason || '安全守卫拦截')
  }

  async function resolveLiveUiBinding(todoRow, proj, liveBinding = null) {
    if (!todoRow?.worktreePath || isWorkspaceProject(proj)) return null
    try {
      const freshBinding = await readReviewBinding(todoRow.worktreePath, { repoPath: proj.repoPath })
      if (shuttingDown || disposed) return null
      if (
        freshBinding
        && liveBinding
        && freshBinding.headSha === liveBinding.headSha
        && Boolean(freshBinding.clean) === Boolean(liveBinding.clean)
        && typeof liveBinding.uiChangedSinceConfirm === 'boolean'
      ) {
        return { ...freshBinding, uiChangedSinceConfirm: liveBinding.uiChangedSinceConfirm }
      }
      if (freshBinding) {
        return await attachUiChangeSinceConfirm(todoRow, proj, freshBinding)
      }
      return null
    } catch {
      return null
    }
  }

  async function checkAutoReviewGuard({
    todoId,
    project = null,
    liveBinding = null,
    baseDrift = null,
    allowedPhases = ['review'],
    ignoreQueue = false,
  } = {}) {
    const cur = db.getTodo(todoId)
    if (!cur) return { eligible: false, reason: 'missing', todo: null, project: null, liveBinding: null, snapshot: null }
    const curProject = db.getProject(cur.projectId) || project
    if (Array.isArray(allowedPhases) && !allowedPhases.includes(cur.phase)) {
      return { eligible: false, reason: 'phase_changed', todo: cur, project: curProject, liveBinding: null, snapshot: null }
    }
    const isRepoCode = Boolean(cur.worktreePath && !isWorkspaceProject(curProject))
    const effectiveBinding = isRepoCode ? await resolveLiveUiBinding(cur, curProject, liveBinding) : null
    if (shuttingDown || disposed) return { eligible: false, reason: 'stopping', todo: cur, project: curProject, liveBinding: effectiveBinding, snapshot: null }
    const latest = db.getTodo(todoId)
    if (!latest) return { eligible: false, reason: 'missing', todo: null, project: curProject, liveBinding: effectiveBinding, snapshot: null }
    const latestProject = db.getProject(latest.projectId) || curProject
    let freshSnap = null
    try {
      freshSnap = buildHostDeliverySnapshotSync(
        { ...latest, phase: 'review' },
        { liveBinding: effectiveBinding, baseDrift },
      )
    } catch {
      freshSnap = null
    }
    const check = evaluateAutoReviewEligibility({
      todo: latest,
      project: latestProject,
      hasRepoCode: Boolean(latest.worktreePath && !isWorkspaceProject(latestProject)),
      confirmed: false,
      readySnap: freshSnap,
      hasOpenDecisionCard: hasActiveDecisionOrPlanCard(todoId),
      hasQueuedFollowUp: ignoreQueue ? false : Boolean(db.getTodoQueueItem?.(todoId)),
      hasRuntime: Boolean(runtime),
      allowedPhases,
    })
    return { ...check, todo: latest, project: latestProject, liveBinding: effectiveBinding, snapshot: freshSnap }
  }

  async function checkAutoReworkGuard({
    todoId,
    project = null,
    liveBinding = null,
    baseDrift = null,
    allowedPhases = ['review'],
    expectedReworkCount = null,
    expectedReviewedAt = null,
    reviewSummary = '',
    ignoreOwnQueue = false,
    requireSession = true,
  } = {}) {
    const cur = db.getTodo(todoId)
    if (!cur) return { eligible: false, reason: 'missing', todo: null, project: null, liveBinding: null, snapshot: null }
    const curProject = db.getProject(cur.projectId) || project
    if (Array.isArray(allowedPhases) && !allowedPhases.includes(cur.phase)) {
      return { eligible: false, reason: 'phase_changed', todo: cur, project: curProject, liveBinding: null, snapshot: null }
    }
    const isRepoCode = Boolean(cur.worktreePath && !isWorkspaceProject(curProject))
    const effectiveBinding = (isRepoCode || liveBinding)
      ? await resolveLiveUiBinding(cur, curProject, liveBinding)
      : null
    if (shuttingDown || disposed) return { eligible: false, reason: 'stopping', todo: cur, project: curProject, liveBinding: effectiveBinding, snapshot: null }
    const latest = db.getTodo(todoId)
    if (!latest) return { eligible: false, reason: 'missing', todo: null, project: curProject, liveBinding: effectiveBinding, snapshot: null }
    const latestProject = db.getProject(latest.projectId) || curProject
    let freshSnap = null
    try {
      freshSnap = buildHostDeliverySnapshotSync(
        { ...latest, phase: 'review' },
        { liveBinding: effectiveBinding, baseDrift },
      )
    } catch {
      freshSnap = null
    }
    const maxAutoReworks = db.getSettings().maxAutoReworks ?? REWORK_STREAK_THRESHOLD
    const effectiveTodo = requireSession ? latest : { ...latest, sessionId: latest.sessionId || '__fallback__' }
    const existingQueueRow = db.getTodoQueueItem?.(todoId) || null
    const hasQueuedFollowUp = ignoreOwnQueue
      ? Boolean(existingQueueRow && existingQueueRow.status === 'queued' && existingQueueRow.resume && !existingQueueRow.resume.autoRework)
      : Boolean(existingQueueRow)
    const check = evaluateAutoReworkEligibility({
      todo: effectiveTodo,
      project: latestProject,
      parsed: { summary: reviewSummary || latest.review?.summary || '' },
      nextReworkCount: Number(latest.reworkCount || 0),
      maxAutoReworks,
      reviewSnap: freshSnap,
      hasOpenDecisionCard: hasActiveDecisionOrPlanCard(todoId),
      hasQueuedFollowUp,
      hasRuntime: Boolean(runtime),
      allowedPhases,
      expectedVerdict: 'CHANGES_REQUESTED',
      expectedReworkCount,
      expectedReviewedAt,
    })
    return { ...check, todo: latest, project: latestProject, liveBinding: effectiveBinding, snapshot: freshSnap, maxAutoReworks }
  }

  async function parkBlockedAutoReview(guard, { fromMemoryHold = false, autoReviewFailover = false, autoReviewRecovery = '', baseDrift = null } = {}) {
    if (shuttingDown || disposed || !guard?.todo?.id) {
      return { ok: true, cancelled: true, guardBlocked: true, reason: guard?.reason || '', todo: guard?.todo || null }
    }
    const todoId = guard.todo.id
    let latest = db.getTodo(todoId)
    if (!latest) return { ok: true, cancelled: true, guardBlocked: true, reason: guard.reason, todo: null }
    const reasonText = formatAutoGuardReason(guard.reason)
    const prefix = fromMemoryHold
      ? '内存恢复后'
      : (autoReviewRecovery === 'restart_resume'
          ? '内核重启续审前'
          : (autoReviewRecovery === 'heal_reopen'
              ? '停滞自愈重开前'
              : (autoReviewFailover ? '审查故障换模前' : '门禁通过后')))
    const timelineMsg = `${prefix}自动送审被安全守卫拦截（${reasonText}），已保留用户卡片并停靠待处理`
    if (autoReviewFailover && latest.phase === 'reviewing' && !activeReviews.has(todoId)) {
      latest = db.updateTodo(todoId, {
        phase: transitionPhase(latest.phase, 'CANCEL'),
        timeline: [...(latest.timeline || []), { at: clock(), event: timelineMsg }],
      })
    } else if (autoReviewRecovery === 'restart_resume' && latest.phase === 'failed') {
      latest = db.updateTodo(todoId, {
        phase: 'review',
        lastError: '',
        timeline: [...(latest.timeline || []), { at: clock(), event: timelineMsg }],
      })
    } else if (latest.phase === 'review') {
      latest = db.appendTodoTimeline(todoId, timelineMsg)
    }
    if (latest.phase === 'review') {
      const baseWake = codeBuildWake({ hasRepoCode: true, todo: latest })
      await wakeManagingTopic(
        latest,
        'build_completed',
        `${baseWake}\n（${prefix}自动送审未启动：${reasonText}）`,
        baseDrift ? { baseDrift } : undefined,
      )
    }
    return { ok: true, cancelled: true, guardBlocked: true, reason: guard.reason, todo: db.getTodo(todoId) || latest }
  }

  async function parkBlockedAutoRework(guard, { sourceLabel = '并发槽位/排队恢复', reviewSummary = '', autoReworkRecovery = '' } = {}) {
    if (shuttingDown || disposed || !guard?.todo?.id) {
      return { queued: false, cancelled: true, guardBlocked: true, reason: guard?.reason || '', todo: guard?.todo || null }
    }
    const todoId = guard.todo.id
    db.removeTodoFromQueue(todoId)
    let latest = db.getTodo(todoId)
    if (!latest) return { queued: false, cancelled: true, guardBlocked: true, reason: guard.reason, todo: null }
    const reasonText = formatAutoGuardReason(guard.reason)
    const timelineMsg = `${sourceLabel}自动返工被安全守卫拦截（${reasonText}），已保留用户卡片并停靠待处理`
    const shouldParkToReview = latest.phase === 'queued'
      || (latest.phase === 'building' && !activeBuilds.has(todoId))
      || (autoReworkRecovery === 'restart_resume' && latest.phase === 'failed')
      || (autoReworkRecovery === 'heal_reopen' && latest.phase === 'todo')
      || (autoReworkRecovery === 'failover' && latest.phase === 'failed')
    if (shouldParkToReview) {
      latest = db.updateTodo(todoId, {
        phase: 'review',
        ...(latest.phase === 'failed' ? { lastError: '' } : {}),
        timeline: [...(latest.timeline || []), { at: clock(), event: timelineMsg }],
      })
    } else if (latest.phase === 'review' || latest.phase === 'confirm') {
      latest = db.appendTodoTimeline(todoId, timelineMsg)
    }
    if (latest.phase === 'review') {
      const pivotNotice = changesRequestedNotice(Number(latest.reworkCount || 0))
      const summaryText = reviewSummary || latest.review?.summary || ''
      const detail = [
        `${sourceLabel}自动返工未启动：${reasonText}`,
        pivotNotice,
        summaryText,
        formatReviewSummaryTruncationNote(latest.review, latest),
      ].filter(Boolean).join('\n')
      await wakeManagingTopic(latest, 'review_changes_requested', detail)
    }
    return { queued: false, cancelled: true, guardBlocked: true, guardNotified: true, reason: guard.reason, todo: db.getTodo(todoId) || latest }
  }

  async function reviewConfirmedUi(todo, note = '') {
    const project = db.getProject(todo.projectId)
    const reviewer = pickAgentByRole(todo.reviewerAgentId || project?.reviewerAgentId, 'reviewer', project?.accountId)
    if (runtime && reviewer?.role === 'reviewer' && reviewer.id !== todo.agentId) {
      const result = await runIndependentReview({ todoId: todo.id, reviewerAgentId: reviewer.id, caller: 'user' })
      return { result, launched: !result.cancelled }
    }
    db.appendTodoTimeline(todo.id, 'UI 确认完成，待独立审查官执行只读审查（不会跳过独立审查）')
    await wakeManagingTopic(
      db.getTodo(todo.id) || todo,
      'ui_confirmed',
      `用户已确认 UI 改动与截图${note ? `（${note}）` : ''}，请调用 run_review 发起独立审查`,
    )
    return { result: { ok: true, todo: db.getTodo(todo.id) || todo }, launched: false }
  }

  // A note is only read. Reading one and reading all of them write the same thing.
  function acknowledgeNote({ id, offerId }, note = '') {
    const now = clock()
    const resolution = { action: 'acknowledge', note, offerId, actor: 'user', resolvedAt: now }
    const { card } = db.transitionCardStatus({
      cardId: id,
      expectedOfferId: offerId,
      fromStatuses: ['open', 'put_aside'],
      toStatus: 'resolved',
      actor: 'user',
      resolution,
      resolvedAt: now,
      putAsideAt: 0,
      eventKind: 'resolved',
      eventPayload: { action: 'acknowledge' },
    })
    const enriched = enrichCardForRead(card)
    emit('core.card.resolved', { card: enriched })
    return { ok: true, card: enriched, resolution }
  }

  /**
   * #351 「全部已读」: marks the notes the user had on screen. The whole list is checked before the first write, so one
   * card that is no note refuses all of them. A note rewritten since then stays unread (`changed`); a closed one is
   * `already` done. Notes that arrived later are not in `items` and stay unread.
   */
  async function acknowledgeCards({ items, caller = '' } = {}) {
    assertCardUserActor(caller, '全部已读')
    if (!Array.isArray(items) || items.length === 0) throw cardSchemaError('items 必须是非空数组，每项包含 cardId 与 offerId')
    if (items.length > MAX_ACKNOWLEDGE_CARDS) {
      throw cardSchemaError(`一次最多标记 ${MAX_ACKNOWLEDGE_CARDS} 条说明（收到 ${items.length} 条），本次一条都没有标记`)
    }
    const notes = items.map(item => ({ id: String(item?.cardId || '').trim(), offerId: String(item?.offerId || '').trim() }))
    for (const { id, offerId } of notes) {
      if (!id || !offerId) throw cardSchemaError('每条说明必须携带 cardId 与当前 offerId（防陈旧误点）')
      const card = db.getCard(id)
      if (!card) throw cardNotFoundError(id)
      if (card.kind !== 'note') throw cardSchemaError(`「${card.title}」不是说明卡，需要单独处理；本次一条都没有标记`)
    }
    const result = { read: [], already: [], changed: [] }
    for (const note of notes) {
      try {
        await withCardTransitionLock(note.id, async () => acknowledgeNote(note))
        result.read.push(note.id)
      } catch (err) {
        if (err.code === 'CARD_ALREADY_CLOSED') result.already.push(note.id)
        else if (err.code === 'CARD_STALE_OFFER') result.changed.push(note.id)
        else throw err
      }
    }
    return result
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
        let reply = null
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
          updatedTopic = clearTopicWaitingFor(card)
          if (updatedTopic && dispatchReply && runtime && validated.formattedText) {
            reply = await deliverCardReply(resolved)
            updatedTopic = db.getTopic(card.topicId)
          }
        }

        const enriched = enrichCardForRead(reply?.card || resolved)
        emit('core.card.resolved', { card: enriched })
        return {
          ok: true,
          card: enriched,
          resolution: enriched.resolution,
          ...(reply ? { replyDelivered: reply.delivered } : {}),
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
            const nextSpec = buildAutoDeliveryCardSpec({ todo, project, snapshot: liveSnapshot, onDemand: card.authorRole === 'system' })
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
                      ...(card.authorRole === 'system'
                        ? { title: nextNormalized.title, summary: nextNormalized.summary, evidence: nextNormalized.evidence, body: nextNormalized.body }
                        : {}),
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

        if (deliveryAction === 'approve_merge' && liveSnapshot.deliveryState.requiresMerge && !liveSnapshot.review.approved && !confirmUnreviewed) {
          throw cardForbiddenError('代码卡尚未通过独立审查。若要未审合入，请再次确认。')
        }

        // #350 A failed merge is decided from `failed`: both ways on lead through the review gate.
        if (todo.phase === 'failed' && ['approve_merge', 'request_changes'].includes(deliveryAction) && pendingMergeFailure(todo)) {
          await retryMerge({ todoId: todo.id })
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
            const dispatch = await reviewConfirmedUi(confirmedTodo, cleanNote)
            actionResult = dispatch.result
            uiReviewLaunched = dispatch.launched
          } else {
            await wakeManagingTopic(
              confirmedTodo,
              'ui_confirmed',
              `用户已确认 UI 改动与截图${cleanNote ? `（${cleanNote}）` : ''}，可继续推进合入或验收`,
            )
            actionResult = { ok: true, todo: confirmedTodo }
          }
        } else if (deliveryAction === 'approve_merge') {
          actionResult = await dispatchMerge({
            todoId: todo.id,
            commitMessage: cleanNote,
            force: Boolean(force),
            caller: 'user',
            confirmUnreviewed: Boolean(confirmUnreviewed),
          }, { waitForGate: false }).catch(async err => {
            // Not merged: the card stays, and says what is in the way now.
            await syncTodoDeliveryCard(todo.id, { trigger: 'merge_failed' }).catch(() => {})
            throw err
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

      return acknowledgeNote(card, cleanNote)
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
    let targetTodo = todoId ? db.getTodo(todoId) : null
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

    const targetProject = targetProjectId ? db.getProject(targetProjectId) : null
    const uiOption = normalized.questions[0]?.options.find(o => o.confirmUi)
    let uiSnapshot = null
    if (uiOption) {
      const revising = targetTodo?.phase === 'confirm' && existingCard && existingCard.id === targetTodo.question?.cardId
        && existingCard.authorSessionId === callerSessionId
      if (caller !== 'worker' || !callerSessionId || callerSessionId !== targetTodo?.sessionId
        || !isCodeKind(targetTodo.kind) || (targetTodo.phase !== 'building' && !revising)) {
        throw cardForbiddenError('confirm_ui 仅允许主程在本卡构建中通过 ask_user 发起')
      }
      if (targetProject?.requireUiConfirm && !isWorkspaceProject(targetProject) && targetTodo.worktreePath) {
        uiSnapshot = await captureWorktreeSnapshot({
          repoPath: targetProject.repoPath, worktreePath: targetTodo.worktreePath,
          baseBranch: targetTodo.baseBranch || targetProject.defaultBranch, baseSha: targetTodo.baseSha,
        }).catch(() => null)
        const current = db.getTodo(todoId)
        if (current?.sessionId !== callerSessionId || current.phase !== targetTodo.phase
          || current.worktreePath !== targetTodo.worktreePath || current.question?.offerId !== targetTodo.question?.offerId) {
          throw cardForbiddenError('构建或决策卡已变化，请重新发起 UI 确认')
        }
        targetTodo = current
      }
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
      if (uiSnapshot?.clean && uiSnapshot.headSha) {
        const diffDigest = uiDiffDigest(uiSnapshot)
        const evidenceDigest = uiEvidenceDigest(card)
        if (diffDigest && evidenceDigest) {
          question.uiConfirmOffer = { headSha: uiSnapshot.headSha, uiDiffDigest: diffDigest, evidenceDigest, optionId: uiOption.id }
        }
      }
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
    let found = db.getTodo(todoId)
    let uiBinding = null
    if (caller === 'user' && found?.question?.uiConfirmOffer && found.worktreePath) {
      const { worktreePath, sessionId } = found
      uiBinding = await readReviewBinding(worktreePath, { repoPath: db.getProject(found.projectId)?.repoPath }).catch(() => null)
      // Re-read the active offer and phase after Git I/O, before validating or resuming.
      found = db.getTodo(todoId)
      if (found?.sessionId !== sessionId || found?.worktreePath !== worktreePath) uiBinding = null
    }
    if (!found) throw new Error(`Todo not found: ${todoId}`)
    assertStopConfirmed(found)
    const activeCard = found.question?.cardId
      ? db.getCard(found.question.cardId)
      : db.findActiveCard({ todoId: found.id, kind: 'decision' })
    const providedOffer = String(offerId || '').trim()
    const cleanCustomText = String(customText || somethingElse || '').trim()

    // Every answer names the card version it answers, before any todo mutation or execution resume (#248, #351).
    if (!providedOffer) throw cardSchemaError('答复决策必须携带当前 offerId（防陈旧误点）')
    if (!activeCard) throw cardNotFoundError(found.question?.cardId)
    if (activeCard.status === 'resolved' || activeCard.status === 'declined') throw cardAlreadyClosedError(activeCard)
    if (activeCard.offerId !== providedOffer) {
      // Records the stale attempt on the card, then throws 409 CARD_STALE_OFFER.
      db.transitionCardStatus({
        cardId: activeCard.id,
        expectedOfferId: providedOffer,
        fromStatuses: ['open', 'put_aside'],
        toStatus: 'resolved',
        actor: caller,
      })
    }
    const extendedCard = isExtendedDecisionCard(activeCard)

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
    } else if (!formattedText && (answers !== undefined || cleanCustomText || (Array.isArray(optionIds) && optionIds.length > 0))) {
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
    } else if (!formattedText && resolvedOptionId) {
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
    const offer = answered.uiConfirmOffer
    delete answered.uiConfirmOffer
    const uiOption = activeCard.questions?.[0]?.options?.find(o => o.confirmUi)
    if (offer && caller === 'user' && project?.requireUiConfirm && isCodeKind(todo.kind)
      && activeCard.todoId === todo.id && activeCard.offerId === answered.offerId && providedOffer === answered.offerId
      && uiBinding?.clean && uiBinding.headSha === offer.headSha
      && uiOption?.id === offer.optionId && resolvedOptionId === offer.optionId && !resolvedAnswers?.[0]?.customText
      && uiEvidenceDigest(activeCard) === offer.evidenceDigest) {
      answered.pendingUiConfirmation = {
        ...offer, todoId: todo.id, cardId: activeCard.id, offerId: activeCard.offerId,
        actor: caller, confirmedAt: answeredAt,
      }
    }
    // An explicit UI decision owns its option IDs, even during a changes-requested rework.
    const reviewGate = !uiOption && todo.review?.verdict === 'CHANGES_REQUESTED'
    const takeover = reviewGate && resolvedOptionId === 'review'
    const nextPhase = transitionPhase(todo.phase, takeover ? 'ANSWER_AT_GATE' : 'ANSWER_QUESTION')
    if (takeover) {
      const row = db.getTodoQueueItem(todo.id)
      if (row?.resume?.keepPhase) holdBuildForRetry(todo, { dispatchId: row.dispatchId || reviewDispatchId(todo) })
    }
    const rework = reviewGate && resolvedOptionId === 'continue'
    const willRun = Boolean(!takeover && runtime && (todo.sessionId || (rework && db.getTodoQueueItem(todo.id)?.status === 'held')))
    const admitted = !willRun || hasBuildSlot(todo.id)

    if (!skipCardSync) {
      db.transitionCardStatus({
        cardId: activeCard.id,
        expectedOfferId: providedOffer,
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
        eventPayload: { via: 'answer_question', optionId: resolvedOptionId, ...(resolvedAnswers ? { answerCount: resolvedAnswers.length } : {}) },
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
    if (willRun) {
      const prompt = `用户决策回复：${answerText || '请继续执行。'}`
      if (!admitted) return { ok: true, ...(await queueResume(updated, { reason: '答复决策', prompt, rework })) }
      await launchOrFallbackResume({ todo: updated, project, buildConfig, prompt, fallbackReason: '答复决策', previousPhase: todo.phase })
    }
    return { ok: true, todo: db.getTodo(todo.id) || updated }
  }

  // #346 An instruction sends a task on without the answers it is still asked for, whatever its phase. The Chief may do
  // that. A person has to name every open decision they give up; cards set aside do not ask.
  function assertDecisionsGivenUp(todoId, caller, closeCardIds) {
    if (caller !== 'user') return
    const pending = db.listCards({ todoId, kind: 'decision', status: 'open', limit: 200 }).cards.find(c => !closeCardIds.includes(c.id))
    if (pending) throw cardDecisionPendingError(pending)
  }

  // Only the named cards of this task close, and only once the instruction is taken: one that fails to start leaves them
  // to be answered.
  async function instruct(via, send, { closeCardIds, ...input }) {
    const named = (Array.isArray(closeCardIds) ? closeCardIds : []).map(String)
    const { todoId, caller = 'user' } = input
    const sent = await send({ ...input, closeCardIds: named })
    if (caller === 'user' && !sent.cancelled && !sent.supersededByCompletion && !shuttingDown && !disposed) {
      settleSupersededCardsForTodo(todoId, { kinds: ['decision'], cardIds: named, via, actor: caller })
    }
    if (!shuttingDown && !disposed && ['queued', 'building'].includes(db.getTodo(todoId)?.phase)) settleLeftGate(todoId, { via, actor: caller })
    return sent
  }

  async function requestChanges(input) {
    return instruct('request_changes', sendBackForChanges, input)
  }

  async function autoReworkTodo({ todoId, note = '', expectedReworkCount = null, expectedReviewedAt = null, liveBinding = null }) {
    return sendBackForChanges({
      todoId,
      note,
      caller: 'kernel',
      autoRework: true,
      expectedReworkCount,
      expectedReviewedAt,
      liveBinding,
    })
  }

  async function messageTodo(input) {
    return instruct('message_todo', sendInstruction, input)
  }

  async function sendBackForChanges({
    todoId,
    note = '',
    caller = 'user',
    humanApproved = false,
    closeCardIds,
    autoRework = false,
    expectedReworkCount = null,
    expectedReviewedAt = null,
    liveBinding = null,
  }) {
    let found = db.getTodo(todoId)
    if (!found) throw new Error(`Todo not found: ${todoId}`)
    if (autoRework) {
      if (memoryGuard) {
        await memoryGuard.check()
        if (shuttingDown) return { ok: true, cancelled: true, todo: db.getTodo(todoId) || found }
      }
      const preGuard = await checkAutoReworkGuard({
        todoId,
        liveBinding,
        allowedPhases: ['review'],
        expectedReworkCount,
        expectedReviewedAt,
      })
      if (shuttingDown || !preGuard.eligible) {
        return { ok: true, cancelled: true, guardBlocked: !shuttingDown, reason: preGuard.reason, todo: preGuard.todo || found }
      }
      found = preGuard.todo || found
      liveBinding = preGuard.liveBinding ?? liveBinding
    }
    assertStopConfirmed(found)
    assertDecisionsGivenUp(todoId, caller, closeCardIds)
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
    if (autoRework && !willRun) {
      throw Object.assign(new Error('缺少可续跑的构建会话，无法自动返工'), { status: 409 })
    }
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
      let latestRaw = db.getTodo(todo.id)
      if (!latestRaw) throw new Error(`Todo not found: ${todoId}`)
      if (autoRework) {
        const postGuard = await checkAutoReworkGuard({
          todoId,
          project,
          liveBinding,
          baseDrift: reworkBaseDrift,
          allowedPhases: ['review'],
          expectedReworkCount,
          expectedReviewedAt,
        })
        if (shuttingDown || !postGuard.eligible) {
          return { ok: true, cancelled: true, guardBlocked: !shuttingDown, reason: postGuard.reason, todo: postGuard.todo || latestRaw }
        }
        latestRaw = postGuard.todo || latestRaw
      }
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
        ...clearPendingUiConfirmation(latestTodo),
        progress: '',
        progressUpdatedAt: 0,
        // #262: On git-repo cards, keep uiConfirmedAt/uiConfirmedSha across rework so non-UI edits
        // (tests/prompts/docs/evidence/backend) do not force duplicate UI confirmation when opt-in
        // `requireUiConfirm` is enabled; git diff against uiConfirmedSha re-triggers only if UI files change.
        ...(!preserveGitUiConfirm ? { uiConfirmedAt: 0, uiConfirmedSha: '' } : {}),
        ...(autoRework ? {} : { reworkCount: Number(latestTodo.reworkCount || 0) + 1 }),
        ...(redline.newlyApproved ? { deployApprovedAt: redline.approvedAt } : {}),
        ...(latestTodo.sessionId && runtime && !buildOrMergeBusy ? { modelState: resetModelStateForTurn(latestTodo, buildConfig) } : {}),
        timeline: [
          ...(latestTodo.timeline || []),
          ...(redline.newlyApproved ? [{ at: redline.approvedAt, event: '用户已人工放行部署红线' }] : []),
          {
            at: clock(),
            kind: 'build.rework',
            ...(autoRework ? { auto: true } : {}),
            event: autoRework ? `自动直通返工：${note || '请按审查意见修改'}` : `要求返工：${note || '请按意见修改'}`,
          },
          ...(reworkBaseDrift?.notice ? [{ at: clock(), event: reworkBaseDrift.notice }] : []),
        ],
      }
      const updated = db.updateTodo(todo.id, changePatch)
      settleSupersededCardsForTodo(todo.id, {
        kinds: ['delivery', 'plan', ...(latestTodo.phase === 'confirm' && caller !== 'user' ? ['decision'] : [])],
        via: autoRework ? 'auto_rework' : 'request_changes',
        actor: caller,
      })
      if (willRun) {
        const autoReworkMeta = autoRework
          ? {
              expectedReworkCount: updated.reworkCount,
              expectedReviewedAt: Number(updated.review?.reviewedAt || 0),
              reviewSummary: String(updated.review?.summary || ''),
            }
          : null
        const sessionContext = followUpSessionContext({
          todo: updated, project, runtime, adapter: adapterForEngine(runtime.getSession?.(updated.sessionId)?.agent),
          direct: admitted && canResumeBuild(updated, project, runtime, buildConfig),
        })
        const prompt = buildFollowUpPrompt({ todo: updated, project, trigger: '返工', queued: !admitted, note, testGate: updated.testGate, review: updated.review, baseDrift: reworkBaseDrift, sessionContext })
        if (!admitted) {
          return {
            ok: true,
            ...(await queueResume(updated, {
              reason: autoRework ? '自动返工' : '要求返工',
              prompt,
              keepPhase,
              rework: true,
              autoRework,
              autoReworkMeta,
            })),
          }
        }
        const launched = await launchOrFallbackResume({
          todo: updated,
          project,
          buildConfig,
          prompt,
          fallbackReason: autoRework ? '自动返工' : '要求返工',
          previousPhase: latestTodo.phase,
          autoRework,
          autoReworkMeta,
        })
        if (autoRework && launched?.resumed && launched?.runId) {
          emit('core.todo.build.started', {
            todo: db.getTodo(todo.id) || updated,
            sessionId: launched.sessionId || updated.sessionId,
            runId: launched.runId,
            configId: buildConfig?.id || updated.activeConfigId,
          })
        }
        if (autoRework && (launched?.cancelled || launched?.queued)) {
          return { ok: true, ...launched }
        }
      }
      return { ok: true, todo: db.getTodo(todo.id) || updated }
    } finally {
      if (heldBuildReservation && !activeBuilds.has(todo.id) && !reservingBuilds.has(todo.id) && db.listTodoQueue().length > 0) {
        await drainTodoQueue().catch(() => {})
      }
    }
  }

  async function sendInstruction({ todoId, note = '', caller = 'user', humanApproved = false, interrupt = false, closeCardIds }) {
    const found = db.getTodo(todoId)
    if (!found) throw new Error(`Todo not found: ${todoId}`)
    if (found.phase === 'confirm' || !isCardBusy(todoId)) assertStopConfirmed(found)
    assertDecisionsGivenUp(todoId, caller, closeCardIds)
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
      const queued = await queueResume(todo, { reason, prompt: note, admission })
      if (replying && caller !== 'user') settleSupersededCardsForTodo(todo.id, { kinds: ['decision'], via: 'message_todo', actor: caller })
      return { ok: true, ...queued }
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
        if (refreshedTodo.phase === 'confirm' && caller !== 'user') {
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
            // #364 The plan's finished steps are gone with the work, as the diffs are.
            if (res.branchDeleted || !todo.branchName) Object.assign(clear, { branchName: '', diffs: [], diffStat: {}, agentTodos: [] })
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
    mergeQueue.leave(todo.id, '任务卡已被停止') // #365 for good: closeQueueMark follows the update below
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

  // Cards being finalized (merged or completed), entered before the first await. Repositories are kept by mergeQueue.
  const inFlightMerges = new Set()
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
    emit('core.todo.deleted', { todoId: todo.id, projectId: todo.projectId, stopped: stopped.length })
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
      const isHeld = t => [t.sessionId, t.reviewSessionId].some(sid => sid && runtime?.pendingCancellation?.(sid))
      const heldCard = db.listSessionIdsByProject(pid).some(isHeld) && db.listTodos({ projectId: pid, includeArchived: true }).find(isHeld)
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
    emit('core.project.deleted', { projectId: pid, accountId: project.accountId, stopped: stopped.length })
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
    cardOver(todo, 'completed')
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
    cardOver(todo, 'closed')
    return { ok: true, todo: updated }
  }

  async function reopenTodo({ todoId }) {
    const todo = db.getTodo(todoId)
    if (!todo) throw new Error(`Todo not found: ${todoId}`)
    const nextPhase = transitionPhase(todo.phase, 'REOPEN')
    const updated = db.updateTodo(todo.id, {
      phase: nextPhase, question: null,
      mergeCommitSha: '', reviewSha: '', review: null, testGate: null,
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

  function listArtifacts(readScope, { accountId } = {}) {
    const groups = new Map()
    // Filesystem manifests belong to the local workbench. A bound caller only sees scoped documents.
    for (const topic of readScope ? [] : db.listTopics({ includeArchived: true, accountId })) {
      let baseDir
      try { baseDir = ensureTopicWorkspace(workspaceDir, topic.id, { create: false }) } catch { continue }
      const manifest = captureWorkspaceManifest(baseDir)
      const files = Object.entries(manifest.files)
        .filter(([path]) => !isSensitiveLocalPath(join(baseDir, path), { dataDir }))
        .map(([path, stat]) => ({ path, ...stat }))
      if (files.length) groups.set(topic.id, {
        topicId: topic.id, projectId: topic.projectId, title: topic.title, baseDir, files, truncated: manifest.truncated, documents: [],
      })
    }
    for (const doc of db.listArtifactDocuments(readScope, { accountId })) {
      if (!groups.has(doc.topicId)) {
        const topic = readScope ? null : db.getTopic(doc.topicId)
        groups.set(doc.topicId, {
          topicId: doc.topicId, projectId: topic?.projectId || '', title: topic?.title || doc.topicId,
          files: [], documents: [],
        })
      }
      groups.get(doc.topicId).documents.push(readScope ? doc : documentForPreview(doc))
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

    // Stall watchdog activity (heartbeats do not refresh the silence timer) and live card telemetry.
    observeSessionActivity(type, data, sessionId)
    if (type === 'chat.model.applied' || type === 'model.applied') return recordModelApplied(data, sessionId)
    if (type === 'chat.usage.updated' || type === 'usage.updated') return recordUsageUpdated(data, sessionId, runId)
    if (type === 'chat.session.replaced') return noteSessionReplaced(sessionId)

    const isCompleted = type === 'chat.run.completed' || type === 'run.completed'
    const isFailed = type === 'chat.run.failed' || type === 'run.failed'
    const isStopped = type === 'chat.run.stopped' || type === 'abort.completed'
    if (!isCompleted && !isFailed && !isStopped) return
    const flags = { isCompleted, isFailed, isStopped }
    // A local stop or a failure with a held stop waits for the engine to confirm the end of the turn (#130).
    if (holdForUnconfirmedStop(event, flags, sessionId, runId)) return
    if (sessionId) unsettledSessions.delete(sessionId)

    // Watchdog-initiated stops own cooldown/failover/transition directly; suppress synthetic chat.run.stopped
    // while still allowing genuine chat.run.completed / chat.run.failed races to settle normally.
    if (isStopped && sessionId && watchdogOwnsStop(sessionId)) return

    // 0. Independent read-only Plan Critique runs (#255 OPT-1 Slice 3)
    // Matched synchronously so other terminal events reach their settlement chain without yielding first.
    const critique = ownedPlanCritique(sessionId, runId)
    if (critique) {
      await settlePlanCritique({ critique, sessionId, runId, data, isCompleted, isStopped })
      return
    }

    // 1. Check active topic runs FIRST (outbox-backed atomic settlement; diagnosis runs outside session lock
    // so stopTopicRun never deadlocks against a slow failure probe, and transient DB locks retry via outbox).
    const matchedTopic = findRunBySession(activeTopicRuns, sessionId, runId)
    if (matchedTopic) {
      const { id: topicId, active } = matchedTopic
      const effectiveRunId = runId || active.runId || ''
      const { userAborted, liveEvent } = liveTerminalEvent(data, flags)

      if (isFailed && !userAborted) {
        if (effectiveRunId && (settledRuns.has(effectiveRunId) || db.hasAppliedSettlement(effectiveRunId))) return
        if (diagnosingTopicRuns.get(topicId)?.dispatchId === active.dispatchId) return
        const refused = data.stop_reason === 'refusal' || data.error_code === 'acp_refusal'
        let errText = withProviderTail(String(data.error || '会话执行失败'), data.turn_tail)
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
    const matchedBuild = findRunBySession(activeBuilds, sessionId, runId)
    if (matchedBuild) {
      const { id: todoId, active } = matchedBuild
      const { liveEvent } = liveTerminalEvent(data, flags)
      await settleLiveBuildRun({ todoId, active, runId: runId || active.runId || '', sessionId, liveEvent })
      return
    }

    // 3. Check active independent reviews (outbox-backed atomic settlement; serialized per todo)
    const matchedReview = findRunBySession(activeReviews, sessionId, runId)
    if (matchedReview) {
      const { id: todoId, active } = matchedReview
      const { liveEvent } = liveTerminalEvent(data, flags)
      await settleLiveReviewRun({ todoId, active, runId: runId || active.runId || '', sessionId, liveEvent })
    }
  }

  const topicWakes = {
    db, sendTopicMessage, emit, isStopping,
    chiefAgentFor: topic => pickAgentByRole(topic.chiefAgentId || db.getSettings().chiefAgentId, 'chief', topic.accountId),
    quotaPaused: (agent, now) => quotaGateStatus({ agent, cooldowns: db.listCooldownsForAgent(agent.id), nowMs: now }).paused,
    canAutoRun: () => Boolean(runtime),
  }
  // Schedules use wall time, independently of the clock injected for the autonomy loops.
  const { saveSchedule, triggerSchedule, tickSchedules } = createScheduleService({
    ...topicWakes, wallClock: () => Date.now(), assertAdhocAgentUnchanged, validateChiefAgentDispatch, startBuild,
    builderAgentFor: (todo, agentId) => builderAgentForTodo(todo, agentId),
    probeQuota: agent => (typeof quotaProbe === 'function' ? quotaProbe : defaultQuotaProbe)({ agent }),
  })
  // #429 Waits for GitHub CI, checked by the schedule poll timer. Without an engine they stay armed and wait for one.
  const externalWaits = createExternalWaits({
    ...topicWakes, clock, log, wakeCarrier, readCi: createGithubCiReader({ signal: abortController.signal }),
  })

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
    const toolNoProgressMs = Math.max(1000, Number(s.buildStallToolNoProgressMs || DEFAULT_STALL_TOOL_NO_PROGRESS_MS))
    const toolMaxMs = Math.max(healMs, toolNoProgressMs, Number(s.buildStallToolMaxMs || DEFAULT_STALL_TOOL_MAX_MS))
    const rawFirst = firstResponseTimeoutMs !== undefined && firstResponseTimeoutMs !== null
      ? Number(firstResponseTimeoutMs)
      : Number(s.firstResponseTimeoutMs || DEFAULT_FIRST_RESPONSE_TIMEOUT_MS)
    const firstResponseMs = Number.isFinite(rawFirst) && rawFirst > 0 ? Math.max(200, Math.floor(rawFirst)) : DEFAULT_FIRST_RESPONSE_TIMEOUT_MS
    return {
      enabled: s.buildStallWatchdog !== false,
      warnMs,
      healMs,
      cooldownMs,
      toolNoProgressMs,
      toolMaxMs,
      firstResponseMs,
    }
  }

  // #613 Decouple long-running tool execution from silence hard-heal:
  // when openTools > 0, independently evaluate two orthogonal channels:
  //   Channel A: OS process-tree attribution & CPU/IO delta (utime+stime, cutime+cstime, Linux wchar, new children)
  //   Channel B: per-session output stream delta (ioBytes from stderr / ACP tool_call_update / stream-json / pi-rpc)
  // Progress on EITHER channel suppresses hard-heal (keeping soft warn only) until toolMaxMs (4h cap).
  // Only when neither channel shows progress for toolNoProgressMs (15m):
  //   - complete observation -> hard-heal at silentMs >= healMs (30m, tool_no_progress)
  //   - incomplete/unavailable/ambiguous observation -> fail-safe degrade to effectiveHealMs (60m, tool_silent_fallback).
  async function evaluateOpenToolStall({ todoId, todo, entry, openTools, now, silentMs, effectiveHealMs, cfg, getTickProcessTable }) {
    if (entry.toolWindowStartedAt == null) entry.toolWindowStartedAt = entry.lastActivityAt ?? now
    const toolElapsedMs = Math.max(silentMs, now - entry.toolWindowStartedAt)
    const toolMaxExceeded = toolElapsedMs >= cfg.toolMaxMs

    if (!entry.toolProbe) {
      entry.toolProbe = {
        lastProgressAt: entry.lastActivityAt || now,
        everObservedProc: false,
        everObservedIo: false,
        everProgressed: false,
        knownKeys: new Set(),
        prevProcs: null,
        prevIoBytes: null,
        active: false,
        lastPids: [],
        probeOk: false,
      }
    }
    const probe = entry.toolProbe
    if (!(probe.knownKeys instanceof Set)) probe.knownKeys = new Set()
    if (entry.lastActivityAt > probe.lastProgressAt) {
      probe.lastProgressAt = entry.lastActivityAt
    }

    // Rule 0: Absolute hard ceiling always applies regardless of process/output/ACP progress.
    if (toolMaxExceeded) {
      probe.active = false
      return {
        shouldHeal: true,
        healReason: 'tool_max_exceeded',
        toolActive: false,
        toolElapsedMs,
        noProgressMs: Math.max(0, now - probe.lastProgressAt),
      }
    }

    let sample = null
    try {
      const processInfo = typeof runtime?.getSessionProcessInfo === 'function'
        ? runtime.getSessionProcessInfo(entry.sessionId)
        : null
      if (typeof probeToolActivity === 'function') {
        sample = await probeToolActivity({
          todoId,
          sessionId: entry.sessionId,
          worktreePath: todo?.worktreePath || '',
          openTools,
          processInfo,
          knownKeys: probe.knownKeys,
          getProcessTable: getTickProcessTable,
          now,
        })
      } else if (processInfo) {
        const table = processInfo.pid ? await getTickProcessTable() : null
        sample = await selectSessionToolProcesses(table, processInfo, {
          worktreePath: todo?.worktreePath || '',
          knownKeys: probe.knownKeys,
        })
      }
    } catch {
      sample = null
    }

    const sampleObj = sample && typeof sample === 'object' ? sample : null
    const sampleAmbiguous = Boolean(sampleObj?.ambiguous)
    const procAvailable = typeof sampleObj?.processAvailable === 'boolean'
      ? sampleObj.processAvailable
      : Boolean(sampleObj?.available && sampleObj.procs instanceof Map)
    const procExpected = typeof sampleObj?.processExpected === 'boolean'
      ? sampleObj.processExpected
      : procAvailable
    const currIoBytes = typeof sampleObj?.ioBytes === 'number' && Number.isFinite(sampleObj.ioBytes) && sampleObj.ioBytes >= 0
      ? sampleObj.ioBytes
      : null
    const ioAvailable = currIoBytes !== null

    // Channel A: Process-tree observation (never discarded by Channel B; never early-exits before Channel B).
    let procBaseline = false
    let procProgressed = false
    if (procAvailable && sampleObj.procs instanceof Map) {
      const procDiff = diffProcessTreeActivity(
        probe.prevProcs ? { procs: probe.prevProcs, ioBytes: null } : null,
        { procs: sampleObj.procs, ioBytes: null },
      )
      procBaseline = procDiff.baseline
      procProgressed = !procBaseline && (procDiff.cpuDeltaMs > 0 || procDiff.ioWriteDelta > 0 || procDiff.newProcCount > 0)
      probe.prevProcs = sampleObj.procs
      probe.lastPids = Array.isArray(sampleObj.pids) ? sampleObj.pids : [...sampleObj.procs.values()].map(p => p.pid)
      if (sampleObj.procs.size > 0) {
        probe.everObservedProc = true
        probe.knownKeys = new Set(sampleObj.procs.keys())
      } else if (!sampleAmbiguous) {
        probe.knownKeys.clear()
      }
      if (procDiff.ioWriteDelta > 0) probe.everObservedIo = true
    }

    // Channel B: Per-session output counter (ALWAYS evaluated independently even when process attribution failed/ambiguous).
    let ioBaseline = false
    let ioProgressed = false
    if (ioAvailable) {
      if (probe.prevIoBytes === null) {
        ioBaseline = true
      } else if (currIoBytes > probe.prevIoBytes) {
        ioProgressed = true
        probe.everObservedIo = true
      }
      probe.prevIoBytes = currIoBytes
    }

    probe.probeOk = procAvailable || ioAvailable
    const anyProgressed = procProgressed || ioProgressed
    if (anyProgressed) {
      probe.everProgressed = true
      probe.lastProgressAt = now
    }
    const noProgressMs = Math.max(0, now - probe.lastProgressAt)
    const observed = probe.everObservedProc || probe.everObservedIo
    const completeObservation = (procAvailable && !sampleAmbiguous) || (!procExpected && ioAvailable)

    // Rule 1: Any confirmed progress within toolNoProgressMs (from own process tree OR session output) suppresses hard-heal.
    if (observed && (anyProgressed || noProgressMs < cfg.toolNoProgressMs)) {
      probe.active = Boolean(probe.everProgressed)
      return {
        shouldHeal: false,
        healReason: '',
        toolActive: probe.active,
        toolElapsedMs,
        noProgressMs,
      }
    }

    // Rule 2: First baseline sample for an active channel — wait one tick before judging delta.
    if ((procBaseline && procAvailable) || (ioBaseline && ioAvailable)) {
      probe.active = false
      return {
        shouldHeal: false,
        healReason: '',
        toolActive: false,
        toolElapsedMs,
        noProgressMs,
      }
    }

    // Rule 3: No progress for >= toolNoProgressMs (or never observed):
    //   - Complete observation with confirmed proc/io -> hard-heal at silentMs >= healMs (tool_no_progress).
    //   - Incomplete / ambiguous / unavailable observation -> fail-safe degrade to legacy effectiveHealMs (tool_silent_fallback).
    if (observed && completeObservation) {
      const shouldHeal = noProgressMs >= cfg.toolNoProgressMs && silentMs >= cfg.healMs
      probe.active = false
      return {
        shouldHeal,
        healReason: shouldHeal ? 'tool_no_progress' : '',
        toolActive: false,
        toolElapsedMs,
        noProgressMs,
      }
    }

    const fallbackHeal = silentMs >= effectiveHealMs
    probe.active = false
    return {
      shouldHeal: fallbackHeal,
      healReason: fallbackHeal ? 'tool_silent_fallback' : '',
      toolActive: false,
      toolElapsedMs,
      noProgressMs,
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
    let tickProcessTablePromise = null
    const getTickProcessTable = () => {
      if (!tickProcessTablePromise) {
        tickProcessTablePromise = listProcesses({ includeCpu: true }).catch(() => null)
      }
      return tickProcessTablePromise
    }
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
          if (entry.toolProbe) entry.toolProbe.lastProgressAt = Math.max(entry.toolProbe.lastProgressAt || 0, sessAct)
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
      if (openTools === 0) {
        entry.toolWindowStartedAt = null
        entry.toolProbe = null
      }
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
                    ...(activeRun.autoReview ? { caller: 'kernel', autoReview: true, autoReviewFailover: true } : {}),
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
                const buildIntent = db.getBuildIntent(todoId)
                const isAutoReworkRun = Boolean(activeRun.autoRework || buildIntent?.autoRework)
                const autoReworkMeta = activeRun.autoReworkMeta || buildIntent?.autoReworkMeta || null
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
                  ...(isAutoReworkRun ? { caller: 'kernel', autoRework: true, autoReworkMeta, autoReworkRecovery: 'failover' } : {}),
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

      // #613 When openTools > 0, probe tool subprocess CPU/output progress (reusing per-tick cached process table).
      let toolDecision = null
      if (openTools > 0) {
        const preProbeActivityAt = entry.lastActivityAt
        toolDecision = await evaluateOpenToolStall({
          todoId, todo, entry, openTools, now, silentMs, effectiveHealMs, cfg, getTickProcessTable,
        })
        if (shuttingDown) return report()
        if (cancellingTodos.has(todoId) || runtime?.pendingCancellation?.(entry.sessionId)) continue
        if (stallWatch.get(todoId) !== entry || entry.lastActivityAt > preProbeActivityAt) continue
      }

      // Soft threshold: mark suspicious + write timeline once; never stop or move the card.
      if (silentMs >= effectiveWarnMs && !entry.suspicious) {
        entry.suspicious = true
        entry.warnedAt = now
        const mins = Math.max(1, Math.round(silentMs / 60000))
        const toolsHint = Array.isArray(entry.activeTools) && entry.activeTools.length
          ? `（活跃工具：${entry.activeTools.slice(-3).join(', ')}）`
          : (openTools > 0 ? `（${openTools} 个工具执行中）` : '')
        const activeHint = toolDecision?.toolActive ? '，检测到工具子进程仍在推进，暂不硬自愈' : ''
        db.appendTodoTimeline(todoId, `停滞看门狗软告警：${entry.phase === 'reviewing' ? '审查' : '构建'}会话已静默约 ${mins} 分钟${toolsHint}${activeHint}，标记为疑似停滞（stall.suspicious）`)
        emit('core.todo.stall.warn', {
          todoId,
          sessionId: entry.sessionId,
          silentMs,
          phase: entry.phase,
          openTools,
          activeTools: [...(entry.activeTools || [])],
          ...(toolDecision?.toolActive ? { toolActive: true } : {}),
        })
        warned.push(todoId)
      }

      // Hard threshold: confirmed stop within stallStopTimeoutMs (5s) + global cooldown (at most 1 card per pass/window).
      const shouldHardHeal = openTools > 0
        ? Boolean(toolDecision?.shouldHeal)
        : (silentMs >= effectiveHealMs || unknownStalled)
      const healReason = openTools > 0
        ? (toolDecision?.healReason || 'tool_silent_fallback')
        : (unknownStalled && silentMs < effectiveHealMs ? 'unknown' : 'silent')
      if (!shouldHardHeal && openTools > 0 && toolDecision?.toolActive && silentMs >= cfg.healMs) {
        skipped.push({
          todoId,
          reason: 'tool_active',
          noProgressMs: toolDecision.noProgressMs,
          toolElapsedMs: toolDecision.toolElapsedMs,
        })
      }
      if (shouldHardHeal) {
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
              reason: '线路长时间没有输出，已进入冷却期。',
            })
          }
          const isReview = entry.phase === 'reviewing'
          let healedMeta = null
          if (isReview) {
            let isAutoReviewHeal = Boolean(healedRun?.autoReview)
            if (!isAutoReviewHeal) {
              const tl = curAfterStop?.timeline || []
              for (let i = tl.length - 1; i >= 0; i -= 1) {
                if (tl[i]?.kind === 'review.start') {
                  isAutoReviewHeal = Boolean(tl[i].autoReview)
                  break
                }
              }
            }
            if (isAutoReviewHeal) healedMeta = { autoReview: true }
          } else {
            const buildIntent = db.getBuildIntent(todoId)
            if (healedRun?.autoRework || buildIntent?.autoRework) {
              healedMeta = {
                autoRework: true,
                autoReworkMeta: healedRun?.autoReworkMeta || buildIntent?.autoReworkMeta || null,
              }
            }
          }
          healed.push(noteHealedForReopen(todoId, entry.phase, now, healedMeta)) // #64: returns todoId
          forgetStall(todoId)
          const healDetailPrefix = healReason === 'tool_no_progress'
            ? `活跃工具子进程已连续无进展约 ${Math.max(1, Math.round((toolDecision?.noProgressMs || 0) / 60000))} 分钟，`
            : healReason === 'tool_max_exceeded'
              ? `活跃工具持续运行约 ${Math.max(1, Math.round((toolDecision?.toolElapsedMs || 0) / 60000))} 分钟已达硬上限，`
              : ''
          if (isReview) {
            activeReviews.delete(todoId)
            recordSupersededCardRun(healedRun, todoId, { stage: 'review', watchdogHealed: true })
            const cur = db.getTodo(todoId)
            const nextPhase = cur && canTransition(cur.phase, 'CANCEL') ? transitionPhase(cur.phase, 'CANCEL') : 'review'
            const updated = db.updateTodo(todoId, {
              phase: nextPhase,
              timeline: [...(cur?.timeline || []), { at: now, event: `停滞看门狗硬自愈：${healDetailPrefix}已确认停止静默审查会话，退回待验收（review）` }],
            })
            emit('core.todo.stall.healed', { todo: updated, previousPhase: 'reviewing', reason: healReason })
            await wakeManagingTopic(updated, 'stall_healed', `${healDetailPrefix}静默审查会话已由看门狗停止并退回待验收`)
          } else {
            activeBuilds.delete(todoId)
            recordSupersededCardRun(healedRun, todoId, { stage: 'build', watchdogHealed: true })
            const cur = db.getTodo(todoId)
            const nextPhase = cur && canTransition(cur.phase, 'CANCEL') ? transitionPhase(cur.phase, 'CANCEL') : 'todo'
            const updated = db.updateTodo(todoId, {
              phase: nextPhase,
              timeline: [...(cur?.timeline || []), { at: now, event: `停滞看门狗硬自愈：${healDetailPrefix}已确认停止静默构建会话，自动退回待办（工作树与分支已保留）` }],
            })
            emit('core.todo.stall.healed', { todo: updated, previousPhase: 'building', reason: healReason })
            await wakeManagingTopic(updated, 'stall_healed', `${healDetailPrefix}静默构建会话已由看门狗停止并退回待办（工作树已保留）`)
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
    try { await flushPendingOutbox({ waitForMerges: false }) } catch {}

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
  const ORPHANED_RUN = Object.freeze({ code: 'RUN_ORPHANED', reason: '任务卡显示运行中，但未找到对应的运行记录' })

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

  function reviewDispatchId(todo) {
    return todo.timeline.findLast(e => e.reviewDispatchId)?.reviewDispatchId || db.getTodoQueueItem(todo.id)?.dispatchId
  }

  // #64 autonomy loops (src/core/entry-loops.mjs). Created before the poll timers and the system views, which read
  // the loop settings, statistics and pending maps. confirmInterruptedStops belongs to the startup recovery created
  // after the settlement factories, so a tick looks it up when it runs.
  const {
    getAutonomy, saveAutonomy, wakeLedgerActive, timelineKinds, chiefIdle, settleTopicTurn, deliverLedgeredWake,
    noteHealedForReopen, scheduleRestartResume, openDrainHandle, drainHandleEnded, reconcileAutonomyAtBoot, tickAutonomy,
    launchCapable, loopStats, pendingReopens, restartResumes, detachedRows,
  } = createAutonomyLoops({
    db, clock, emit, log, drainOnStartup, isStopping, RESTART_INTERRUPTION,
    activeTopicRuns, stoppingTopics, activeBuilds, activeReviews, inFlightMerges, mergeQueue, settlingRuns, stallWatch,
    topicStopPending, topicCompacting, hasPendingTopicOutbox, settleTopicModelSelection,
    sendTopicMessage, wakeCarrier, cancelQueuedWakeCopy, wakeManagingTopic,
    gateOwnerFor, readTodoBaseDrift, isSessionUnsettled, startBuild, runIndependentReview, drainTodoQueue,
    pickAgentByRole, syncQuotaPause, quotaPauseForTodo,
    confirmInterruptedStops: (now, a) => confirmInterruptedStops(now, a),
    isReviewHeld: id => memoryHold.isReviewHeld(id),
  })

  // #59 size-based log rotation threshold for the hygiene sweep below.
  const LOG_ROTATE_BYTES = Math.max(1, Math.floor(Number(logRotateBytes)) || DEFAULT_LOG_ROTATE_BYTES)

  // #150 hygiene: logs (rotation + hard cap), backups, orphan worktrees, owned temp dirs; per-card temp cleanup on
  // terminal transitions. Cards listed by activeTodoIds are never cleaned; `preparing` pauses the orphan worktree pass.
  const hygieneService = createHygieneService({
    db, dataDir, workspaceDir, logDir, logRotateBytes: LOG_ROTATE_BYTES, log, clock,
    tempRoots: hygiene?.tempRoots || [],
    reportRoots: hygiene?.reportRoots || [],
    backupDirs: hygiene?.backupDirs || [],
    managedHome: hygiene?.managedHome || '',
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

  // #417 Beyond its turns, which the runtime knows: the session's card is waiting for a slot, in its gate, in review or
  // on its way into the main branch.
  function sessionInUse(sessionId) {
    return db.listTodosBySessionId(sessionId).some(todo => isActivePhase(todo.phase) || isCardBusy(todo.id) || Boolean(mergeQueue.find(todo.id)))
  }

  const idleSessions = createIdleSessions({
    runtime, timeoutMs: acpIdleCloseMs, log, inUse: sessionInUse,
    isOver(sessionId) {
      const cards = db.listTodosBySessionId(sessionId)
      return cards.length > 0 && cards.every(todo => isTerminalPhase(todo.phase))
    },
  })

  // #426 A host short of memory: idle sessions close earlier, and at a critical level new work waits.
  const memoryGuard = readHostPressure
    ? createHostPressureGuard({ read: readHostPressure, onReclaim: () => idleSessions.reclaim(), confirmMs: hostPressureConfirmMs, clock, signal: abortController.signal, log })
    : null
  const memoryHold = createMemoryHold({
    db, log, guard: memoryGuard, canLaunch: drainOnStartup !== false, isStopping, writeProgress,
    drainTodoQueue, runIndependentReview, wakeManagingTopic,
  })
  // #609: monitor() samples CPU counters purely in memory and only touches gate.sqlite on pause transitions.
  const stopCpuMonitor = (schedulePollMs > 0 || watchdogPollMs > 0) && !process.env.IC_GATE_SESSION
    ? testAdmission.monitor() : null

  // The card is merged, completed or closed: what it leaves behind goes after the caller has returned.
  function cardOver(todo, reason) {
    hygieneService.scheduleCard(todo, reason)
    idleSessions.cardOver(todo)
  }

  // #59 daily maintenance and the #150 startup hygiene sweep (src/core/entry-loops.mjs). Created before the poll
  // timers that tick it; syncWorkJournal belongs to the merge settlement created later, so it is looked up per call.
  // The timers and the wall clock are looked up per call as well, exactly as the inline code did (a test that mocks
  // the global timers after the engine is built still drives the startup sweep).
  const {
    dailyStatus, previewSpace, scheduleStartupHygiene, cancelStartupHygiene, runTopicAutoArchive, tickMaintenance,
  } = createDailyMaintenance({
    db, runtime, clock, emit, log, isStopping, hygiene, hygieneService, activeTopicRuns,
    wallClock: () => Date.now(),
    setTimeout: (...a) => setTimeout(...a),
    clearTimeout: (...a) => clearTimeout(...a),
    syncWorkJournal: () => syncWorkJournal(),
  })

  if (launchCapable && !holding()) externalWaits.recover()
  if (Number(schedulePollMs) > 0) {
    scheduleTimer = setInterval(() => {
      if (preparingReplacement) return
      void tickSchedules().catch(err => log?.warn?.('[core] tickSchedules failed', { error: String(err?.message || err) }))
      if (holding()) return
      if (launchCapable) void externalWaits.tick().catch(err => log?.warn?.('[core] tickExternalWaits failed', { error: String(err?.message || err) }))
      void tickMaintenance().catch(err => log?.warn?.('[core] tickMaintenance failed', { error: String(err?.message || err) }))
      void memoryHold.tick().catch(err => log?.warn?.('[core] tickHostPressure failed', { error: String(err?.message || err) }))
      void tickWatchdog().catch(err => log?.warn?.('[core] tickWatchdog failed', { error: String(err?.message || err) }))
      void tickQuotaGate().catch(err => log?.warn?.('[core] tickQuotaGate failed', { error: String(err?.message || err) }))
      void tickAutonomy().catch(err => log?.warn?.('[core] tickAutonomy failed', { error: String(err?.message || err) }))
      void memoryProposals.tick().catch(() => log?.warn?.('[core] memory proposal tick failed'))
    }, Math.max(1000, Number(schedulePollMs)))
    scheduleTimer.unref?.()
  } else if (Number(watchdogPollMs) > 0) {
    watchdogTimer = setInterval(() => {
      if (holding()) return
      void memoryHold.tick().catch(err => log?.warn?.('[core] tickHostPressure failed', { error: String(err?.message || err) }))
      void tickWatchdog().catch(err => log?.warn?.('[core] tickWatchdog failed', { error: String(err?.message || err) }))
      void tickQuotaGate().catch(err => log?.warn?.('[core] tickQuotaGate failed', { error: String(err?.message || err) }))
      void tickAutonomy().catch(err => log?.warn?.('[core] tickAutonomy failed', { error: String(err?.message || err) }))
    }, Math.max(1000, Number(watchdogPollMs)))
    watchdogTimer.unref?.()
  }

  // ---- Config / Project writes ----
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
      ...(allowSafetyValveChanges && (args.build_stall_tool_no_progress_ms !== undefined || args.buildStallToolNoProgressMs !== undefined)
        ? { buildStallToolNoProgressMs: args.build_stall_tool_no_progress_ms ?? args.buildStallToolNoProgressMs }
        : {}),
      ...(allowSafetyValveChanges && (args.build_stall_tool_max_ms !== undefined || args.buildStallToolMaxMs !== undefined)
        ? { buildStallToolMaxMs: args.build_stall_tool_max_ms ?? args.buildStallToolMaxMs }
        : {}),
      ...(args.harness ? { defaultHarness: args.harness } : {}),
    })
    return { settings: updatedSettings, chief: updatedChief }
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
    autoReviewAfterGate,
    autoReworkOnChangesRequested,
    autoMergeAfterReview,
    requireHumanForDeploy,
    requireUiConfirm,
    accountId = '',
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
      if (dup && dup.accountId !== accountId) throw new Error(`该目录已被另一个账号的项目使用，请换一个目录：${target}`)
      if (dup) throw new Error(`该目录已是项目「${dup.displayName || dup.name}」，无需重复导入：${target}`)
    }
    const extras = {
      accountId,
      description,
      ...(accent ? { accent } : {}),
      ...(testTimeoutSec !== undefined ? { testTimeoutSec } : {}),
      ownerAgentId,
      reviewerAgentId,
      ...(autoDispatch !== undefined ? { autoDispatch } : {}),
      ...(autoAnswerRoutine !== undefined ? { autoAnswerRoutine } : {}),
      ...(autoReviewAfterGate !== undefined ? { autoReviewAfterGate } : {}),
      ...(autoReworkOnChangesRequested !== undefined ? { autoReworkOnChangesRequested } : {}),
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
      if (!inspected.isGitRepo) throw new Error(`指定路径不是 Git 仓库：${resolvedPath}。普通文件夹请选「文件夹工作区」。`)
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

  async function getModelCatalog(input = {}, manual = false) {
    const harnessFilter = String(input?.harness || input?.id || '').trim()
    const filterBase = stripAcpSuffix(harnessFilter)
    if (input?.refresh === true && adapters && (!holding() || manual)) {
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
  // Local workbench calls have no session. Only the host can bind an RPC to an agent.
  function searchScopes(opts) {
    return opts?.identity ? knowledgeReadScopes(orchestrator, opts.identity.sessionId) : {}
  }

  // The local workbench is the only confirmer. Bound sessions keep their MCP read/write policy.
  function memoryAccess(opts) {
    if (!opts?.identity) return { actor: 'user', readScope: null, user: true, accountId: opts?.accountId }
    const { memoryReadScope } = searchScopes(opts)
    return { actor: opts.identity.sessionId, readScope: memoryReadScope, user: false }
  }

  function memoryUser(opts) {
    const access = memoryAccess(opts)
    if (!access.user) throw makeRpcError('请在工作台确认记忆操作', ERROR_CODES.RPC_BAD_INPUT, 403)
    return access
  }

  const selectDomain = input => tidyDomain(input, message => makeRpcError(message, ERROR_CODES.RPC_BAD_INPUT, 400))
  const requestedDomain = input => input.scope || input.projectId || input.scopeId ? selectDomain(input) : null

  // `topic.waiting` is derived from a decision card (ask_user, the card actions, the boot backfill), never page input.
  function assertNoWaitingWrite(payload) {
    if (payload?.waiting === undefined) return
    throw makeRpcError('话题的等待状态由决策卡派生，不能直接写入', ERROR_CODES.RPC_BAD_INPUT, 400)
  }

  async function dispatchRpc(name, input = {}, opts = {}) {
    // #59: the client's view (active topic, page sizes) rides the HTTP envelope so every `state` an RPC returns is
    // built for it; AsyncLocalStorage keeps concurrent RPCs from seeing each other's view.
    // #578 `opts.accountId` is who is logged in, set by the HTTP server once a second account exists. Lists and new rows
    // take it from the payload, where a value sent by the page never survives.
    const { accountId } = opts || {}
    if ((accountId !== undefined || (opts?.view && typeof opts.view === 'object')) && rpcView.getStore() === undefined) {
      return rpcView.run({ ...opts.view, accountId }, () => dispatchRpc(name, input, opts))
    }
    const { accountId: teamOf, ...payload } = input && typeof input === 'object' ? input : {}
    if (accountId !== undefined) payload.accountId = accountId
    if (accountId && (payload.scope === 'global' || (name === 'save-memory' && !payload.id && !payload.scope))) {
      Object.assign(payload, { scope: 'global', scopeId: accountId })
    }
    if (migration && !migrationState(db).connections && ['refresh-quota-provider','refresh-all-quotas','test-notification','save-notifications','save-quota-provider'].includes(name)) {
      throw Object.assign(new Error('请先在备份与迁移中确认外部连接。'), {status:409})
    }
    switch (String(name || '')) {
      case 'get-state':
        return getStateSnapshot(payload)
      case 'get-diagnostics':
        return getDiagnostics()
      // #360 Only what this process already holds in memory. Not a part of get-state, which every client polls.
      case 'get-runtime-pulse':
        return {
          uptimeMs: Math.round(process.uptime() * 1000),
          warnMs: pulse?.warnMs ?? null,
          events: pulse?.events() ?? [],
          lastExit,
        }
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
        return listSkills(opts.identity ? { projectId: payload.projectId } : payload)
      case 'get-retention-status':
        return {
          retentionDays: db.getSettings().retentionDays,
          wakeLogCount: db.listWakeLog(500).length,
          attachmentCount: db.countAttachments(),
          documentCount: db.countDocuments(),
          ...dailyStatus(),
          ...(payload.preview === true ? { preview: await previewSpace() } : {}),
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
      case 'save-agent': {
        const agent = teamOf ? { ...payload, accountId: teamOf } : payload
        return { agent: migration && opts.authenticatedUser === true ? saveReleasedAgent(db, agent) : db.saveAgent(agent), state: getStateSnapshot() }
      }
      // #578 The administrator sees and edits every team. The state holds only the caller's own.
      case 'list-account-agents':
        return { agents: db.listAgents({ accountId: teamOf || '' }) }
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
      // Same scope as the test budget, shared by the user's kernels and command-line runners.
      case 'get-test-gate-status':
        return { testGate: testAdmission.status() }
      case 'save-test-gate-settings': {
        const { accountId: _, ...patch } = payload // keys it does not know are refused
        return { testGate: testAdmission.save(patch) }
      }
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
        assertNoWaitingWrite(payload)
        return { topic: db.createTopic(payload), state: getStateSnapshot() }
      case 'update-topic': {
        assertNoWaitingWrite(payload)
        const patch = { ...payload }
        if (patch.title !== undefined && patch.isUserNamed === undefined) {
          patch.isUserNamed = true
        }
        return { topic: updateTopicSettings(payload.id || payload.topicId, patch), state: getStateSnapshot() }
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
        return { log: db.listTopicArchiveLog({ limit: payload.limit, topicId: payload.topicId || '', accountId }) }
      case 'list-topics-page':
        return db.listTopicsPage({ limit: payload.limit, cursor: payload.cursor || '', includeArchived: Boolean(payload.includeArchived), archivedOnly: Boolean(payload.archivedOnly), accountId })
      case 'list-todos-page': {
        const res = db.listTodosPage({
          projectId: payload.projectId || '',
          phases: payload.phase ? [String(payload.phase)] : (Array.isArray(payload.phases) ? payload.phases : null),
          limit: payload.limit,
          cursor: payload.cursor || '',
          includeArchived: Boolean(payload.includeArchived),
          projection: 'card',
          accountId,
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
      case 'cancel-topic-queue-item':
        return cancelTopicQueueItem(payload.id || payload.queueItemId)
      case 'promote-topic-queue-item':
        return promoteTopicQueueItem(payload.topicId, payload.id || payload.queueItemId)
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
        return { todos: db.listTodosPage({ projectId: payload.projectId || '', archivedOnly: true, limit: 2000, projection: 'card', accountId }).todos.map(todoCardStub) }
      case 'retry-merge':
        assertGateHasNoCard(payload.todoId, 'delivery')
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
        // Only browser RPCs pass here. The Chief and resolve-card invoke the kernel actions directly.
        if (['approve_deploy', 'approve_merge', 'confirm_plan', 'complete'].includes(payload.action)) {
          const kind = payload.action === 'confirm_plan' ? 'plan' : 'delivery'
          assertGateHasNoCard(todoId, kind)
          if (payload.offerId) {
            const { snapshot } = await getDeliverySnapshot({ todoId })
            assertGateHasNoCard(todoId, kind)
            if (snapshot.snapshotOfferId !== String(payload.offerId).trim()) {
              throw cardStaleOfferError({ cardId: todoId, expectedOfferId: snapshot.snapshotOfferId, providedOfferId: String(payload.offerId).trim() })
            }
          }
        }
        // Several legacy buttons could release the deploy redline as a side effect.
        if (payload.humanApproved && ['start_build', 'retry_continue', 'retry_fresh', 'confirm_plan', 'answer_question', 'request_changes', 'message_todo'].includes(payload.action)) {
          const todo = db.getTodo(todoId)
          if (todo && !todo.deployApprovedAt && gateOwnerFor(todo) === 'human') assertGateHasNoCard(todoId, 'delivery')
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
            await confirmPlan({
              todoId,
              note: payload.note || '',
              caller: 'user',
              humanApproved: Boolean(payload.humanApproved),
            })
            break
          }
          case 'answer_question':
            // #346 For API callers only: the Wish Desk answers through resolve-card.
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
            await dispatchMerge({
              todoId,
              commitMessage: payload.note || '',
              force: Boolean(payload.force),
              caller: 'user',
              confirmUnreviewed: Boolean(payload.confirmUnreviewed),
            }, { waitForGate: false })
            break
          }
          case 'request_changes':
            await requestChanges({
              todoId,
              closeCardIds: payload.closeCardIds,
              note: payload.note || '',
              caller: 'user',
              humanApproved: Boolean(payload.humanApproved),
            })
            break
          case 'message_todo':
            await messageTodo({
              todoId,
              closeCardIds: payload.closeCardIds,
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
      case 'set-memory-proposals':
      case 'get-memory-proposals':
      case 'review-memory-proposal': {
        const access = memoryUser(opts)
        const domain = selectDomain(payload)
        const project = domain.scope === 'project' && db.getProject(domain.scopeId)
        if (!project || project.systemKey) throw makeRpcError('请选择有效项目', ERROR_CODES.RPC_BAD_INPUT, 400)
        if (name === 'set-memory-proposals') return memoryProposals.configure(project, payload.enabled)
        if (name === 'review-memory-proposal') return memoryProposals.review(project.id, payload, access)
        return memoryProposals.status(project.id, payload)
      }
      case 'get-injection-diagnostics':
        // Only an in-process host can supply the caller. Never accept identity from payload or view.
        return injectionDiagnostics(orchestrator, opts?.identity?.sessionId, payload, (id, account) => pickAgentByRole(id, 'chief', account))
      case 'list-memories':
        return { memories: db.listMemories(payload, searchScopes(opts).memoryReadScope), homeBudget: resolveMemoryHomeBudget(null, process.env) }
      case 'save-memory':
        memoryUser(opts)
        return db.saveMemoryWithFeedback(payload, { actor: 'user', actorKind: 'user', source: 'ui' })
      case 'get-memory-governance':
        return db.memoryGovernance(payload, memoryAccess(opts).readScope)
      case 'curate-memories':
        memoryUser(opts)
        return db.curateMemories(payload, { actor: 'user', actorKind: 'user', source: 'ui' })
      case 'delete-memory':
        memoryUser(opts)
        return { memory: db.setMemoryArchived(payload.id || payload.memoryId, true, { actor: 'user', actorKind: 'user', source: 'ui' }) }
      case 'list-memory-history': {
        const { readScope } = memoryAccess(opts)
        const domain = requestedDomain(payload)
        const history = db.listMemoryHistory({ ...payload, ...domain }, readScope)
        return { history, revision: readScope || domain || payload.batchId ? history[0]?.revision || 0 : db.getMemoryRevision() }
      }
      case 'undo-memory-history':
        memoryUser(opts)
        return db.undoMemoryHistory(payload?.historyId || payload?.id, { actor: 'user', actorKind: 'user', source: 'ui' })
      case 'merge-memories':
        memoryUser(opts)
        return db.mergeMemories({ ...(payload || {}), actor: 'user', actorKind: 'user', source: 'ui' })
      case 'list-work-journal':
        return { entries: db.listWorkJournal(payload || {}) }
      case 'export-memory-tidy':
      case 'get-memory-tidy-status': {
        const stale = memoryTidy.reconcile()
        if (stale) await stale
        return memoryTidy.status({ ...payload, domain: requestedDomain(payload), access: memoryAccess(opts), exporting: name === 'export-memory-tidy' })
      }
      case 'get-memory-tidy-evidence':
        return memoryTidy.evidence(payload, memoryAccess(opts), requestedDomain(payload))
      case 'rollback-memory-tidy':
        return memoryTidy.rollback(payload, memoryUser(opts), requestedDomain(payload))
      case 'cancel-memory-tidy':
        return memoryTidy.cancel(payload, memoryUser(opts))
      case 'tidy-memories':
        return await tidyMemories(payload, { requireWhy: true, access: memoryUser(opts) })
      case 'rebuild-memory-index':
        // #298: the index is derived data. Refill it from the memories in force, also after it was given up on.
        return { index: db.rebuildMemoryFts() }

      // Documents
      case 'list-artifacts':
        return listArtifacts(searchScopes(opts).documentReadScope, { accountId })
      case 'list-documents': {
        const limit = Number.isSafeInteger(payload.limit) && payload.limit > 0 ? Math.min(payload.limit, 100) : 20
        const result = db.listDocumentsPage({ ...payload, limit }, searchScopes(opts).documentReadScope)
        if (payload.includeContent) result.documents = result.documents.map(documentForPreview)
        return result
      }
      case 'get-document':
        return { document: documentForPreview(db.getDocument(payload.id || payload.documentId, searchScopes(opts).documentReadScope)) }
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
        return { quotaGate: quotaGateDiagnostics({ accountId }) }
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
        if (migration && saveInput.id) {
          const previous = db.getQuotaProvider(saveInput.id)
          if (previous?.apiKey && ['baseUrl','provider','harness','authMode','credentialPath'].some(
            k=>saveInput[k]!==undefined && String(saveInput[k]).trim()!==previous[k]
          ) && !saveInput.clearApiKey && (!saveInput.apiKey || saveInput.apiKey===previous.apiKey)) {
            throw Object.assign(new Error('服务地址或认证方式已变更，请清空或重新填写凭据。'),{status:409})
          }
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
        const records = db.listUsageRecords({ sinceMs: Number(payload.sinceMs || 0), limit: payload.limit == null ? null : Number(payload.limit), accountId })
        for (const record of records) if (db.adhocProjectId(record.projectId) === record.projectId) record.projectId = ''
        return summarizeLocalTokenUsage(records, { windowMs: Number(payload.windowMs || 0), range: String(payload.range || ''), nowMs: clock() })
      }

      // Search
      case 'search-workspace': {
        const dbHits = db.searchWorkspace(payload.query, payload, searchScopes(opts))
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
      case 'open-gate-card':
        return openGateCard({ todoId: payload.todoId })
      case 'resolve-card': {
        const { caller: _ignoredCaller, ...restPayload } = payload
        return { ...(await resolveCard({ ...restPayload, caller: 'user' })), state: getStateSnapshot() }
      }
      case 'acknowledge-cards':
        return { ...(await acknowledgeCards({ items: payload.items, caller: 'user' })), state: getStateSnapshot() }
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
      case 'archive-card':
      case 'unarchive-card':
        return setCardArchived({ cardId: payload.cardId || payload.id, archived: name === 'archive-card', caller: 'user' })
      case 'resend-card-reply':
        return { ...(await resendCardReply({ cardId: payload.cardId || payload.id, caller: 'user' })), state: getStateSnapshot() }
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
          accountId,
        })

      case 'compact-topic-session':
        return compactTopicSession(payload)
      case 'set-topic-model': return setTopicModel(payload) // #68; one line in place of the blank one = zero line drift
      default:
        throw makeRpcError(`RPC not found: ${name}`, ERROR_CODES.RPC_NOT_FOUND, 404)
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
    if (rec.via === 'runtime') return Boolean(rec.requiresConfirmation || runtime?.pendingCancellation?.(rec.sessionId) || runtime?.isRunning?.(rec.sessionId))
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
        if (status?.pending) {
          held = status.held
          acknowledgeable = status.acknowledgeable
        } else if (rec.requiresConfirmation) {
          held = [{ reason: 'prompt-abandoned', since: rec.heldAt }]
          acknowledgeable = !runtime?.isRunning?.(rec.sessionId)
        } else continue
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

  const memoryTidy = createMemoryTidy({
    db, runtime, workspaceDir, clock, log, emit, readLastAssistantReply,
    conflict: message => makeRpcError(message, ERROR_CODES.RPC_BAD_INPUT, 409),
    missing: () => makeRpcError('整理记录或证据不存在', ERROR_CODES.RPC_NOT_FOUND, 404),
    stopTimeoutMs: Math.max(50, Math.min(8000, Number(stallStopTimeoutMs) || 5000)),
    maintenanceRecord, beginMaintenanceTurn, settleMaintenanceTurn, maintenanceStopView,
    holdTidyStop(sessionId) {
      const rec = maintenanceRecord('tidy')
      if (rec?.sessionId !== sessionId) return
      writeMaintenanceTurns({ ...maintenanceTurns(), tidy: { ...rec, heldAt: clock(), requiresConfirmation: true } })
    },
  })

  const memoryProposals = createMemoryProposals({
    db, clock, tidy: memoryTidy, activity: () => runtime?.runSequence?.(),
    stopping: () => isStopping() || holding(),
    held(recovering) {
      if (recovering) {
        // A crash between sending and recording the local terminal is not evidence of a stop.
        const rec = maintenanceRecord('tidy')
        if (rec && !runtime?.pendingCancellation?.(rec.sessionId)) {
          writeMaintenanceTurns({ ...maintenanceTurns(), tidy: { ...rec, heldAt: clock(), requiresConfirmation: true } })
        }
        return Boolean(rec)
      }
      return Boolean(heldMaintenanceTurn('tidy'))
    },
    busy: () => memoryGuard?.holding() || hygieneService.running || runtime?.hasPendingRuns?.()
      || [activeBuilds, activeReviews, activeGates, activeTopicRuns, stoppingTopics, inFlightMerges,
        activePlanCritiques, preparingRuns, reservingBuilds, reservingReviews, settlingRuns].some(set => set.size)
      || db.db.prepare(`SELECT 1 FROM todos WHERE phase IN ('queued','building','reviewing','merging')
        UNION ALL SELECT 1 FROM topics WHERE running=1 UNION ALL SELECT 1 FROM topic_queue LIMIT 1`).get(),
    route() {
      const chief = pickAgentByRole(db.getSettings().chiefAgentId, 'chief')
      if (!chief || !runtime || !drainOnStartup) return { skip: 'model_unavailable' }
      const quotaSnapshots = db.listQuotaProviders(), nowMs = clock()
      const cooldowns = db.listCooldownsForAgent(chief.id)
      const pick = pickStartConfig({ agent: chief, cooldowns, quotaSnapshots, nowMs })
      if (db.getActiveQuotaPause(chief.id) || quotaGateStatus({ agent: chief, cooldowns, nowMs }).paused
        || evaluateConfigQuota(pick.config, quotaSnapshots, { nowMs }).state === 'exhausted') return { skip: 'budget_exhausted' }
      const engine = resolveRuntimeEngine(pick.config.harness)
      if (pick.reason === 'all-cooling' || harnessUpdater.isUpdating(engine) || !runtime.canRunToolFree?.(engine)
        || installDetections.get(pick.config.harness)?.install?.installed === false) return { skip: 'model_unavailable' }
      if (migration) assertAgent(db, chief, pick.config)
      return { engine, chief, config: pick.config, reason: pick.reason }
    },
  })

  async function tidyMemories(input = {}, { requireWhy = false, access = memoryUser() } = {}) {
    const { projectId = '', dryRun = false, planId = '', agentId = '', timeoutMs, background = false } = input
    const stale = memoryTidy.reconcile()
    if (stale) await stale
    const cleanPlanId = String(planId || '').trim()
    const chief = pickAgentByRole(agentId || db.getChiefAgentId(input.accountId), 'chief', input.accountId)
    if (migration) assertAgent(db, chief)
    if (cleanPlanId && !dryRun) return memoryTidy.confirm(input, cleanPlanId, access)
    // #130: a previous tidy-up turn still unconfirmed keeps its session; no second session or prompt beside it.
    const held = !memoryTidy.running() && heldMaintenanceTurn('tidy')
    if (held) {
      throw makeRpcError(`上一次记忆整理的引擎回合尚未确认停止（会话 ${held.sessionId}），已保留该会话；${access.accountId ? '请管理员' : '请先'}在记忆页「确认已停止」再整理`, ERROR_CODES.RPC_BAD_INPUT, 409)
    }
    const domain = dryRun || input.scope != null || input.scopeId != null || input.accountId !== undefined ? selectDomain(input)
      : { scope: 'legacy', scopeId: '', projectId: String(projectId || '').trim() }
    if (domain.scope !== 'legacy' && !scopeExists(db, domain)) throw makeRpcError('记忆范围不存在', ERROR_CODES.RPC_BAD_INPUT, 404)
    ensureRuntimeAvailable()
    if (memoryTidy.running()) {
      const status = memoryTidy.status({ domain, access })
      if (status.status === 'idle') throw makeRpcError('另一范围正在整理，请稍后重试', ERROR_CODES.RPC_BAD_INPUT, 409)
      return { ok: true, inProgress: true, ...status }
    }
    const pick = pickStartConfig({
      agent: chief || { harness: defaultHarness, authMode: 'native' },
      cooldowns: chief ? db.listCooldownsForAgent(chief.id) : [],
      quotaSnapshots: db.listQuotaProviders(),
      nowMs: clock(),
    })
    if (migration) assertAgent(db, chief, pick.config)
    const engine = resolveRuntimeEngine(pick.config.harness)
    if (harnessUpdater.isUpdating(engine)) {
      throw Object.assign(new Error(`引擎 ${engine} 正在更新中，请等待更新完成后再试`), { status: 409, code: 'HARNESS_UPDATE_IN_PROGRESS' })
    }
    return memoryTidy.start({
      scan: scanMemories(db, domain, access), domain, access, chief, config: pick.config, engine,
      dryRun, timeoutMs, background, requireWhy,
      agent: migration && chief ? { agentId: chief.id } : {},
    })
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
    cancelStartupHygiene()
    idleSessions.stop()
    memoryHold.stop()
    stopCpuMonitor?.()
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
    installDetections.dispose()
    try { harnessUpdater.dispose() } catch {}
    try { abortController.abort() } catch {}
    hygieneService.close()
    return db.close()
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

  // True when the user picked a config after the last turn (selectedModelState; no turn has run with it) and the next
  // turn cannot go on in the current session with it. Same rule as launchTopicTurn and setTopicModel (freshSessionNext).
  function topicSessionLeftBehind(topic, sessionEngine) {
    const ms = topic.modelState
    if (ms?.actualModelSource !== 'user-selection' || ms.pendingSelection) return false
    const { config } = pickTopicConfig(topic, pickAgentByRole(topic.chiefAgentId || db.getSettings().chiefAgentId, 'chief', topic.accountId)).pick
    return resolveRuntimeEngine(config.harness) !== sessionEngine || !sameSessionProfile(runtime, topic.sessionId, sessionEngine, config)
  }

  // The harness, engine and adapter that compacting this topic is about, all taken from one manifest. The Chief agent's
  // own harness does not decide: the composer can switch a topic to any engine of the catalog (#362). Two cases:
  //   • basis 'session': /compact goes to the topic's engine session, so the engine that session runs on decides. A
  //     model picked while a turn runs (`pendingSelection`) applies from the next turn on and is not looked at.
  //   • basis 'next-turn': there is no session to compact, so the pre-check answers for the config the next message
  //     would start with. That is a topic without a session, and one whose session the next turn leaves behind because
  //     the user has picked another engine (or Hermes profile) since the last turn: compacting it would be for nothing.
  function topicCompactionTarget(topic) {
    const manifestEngine = m => String(m._meta?.['infinite-code']?.engine || stripAcpSuffix(m.id))
    let engine = topic?.sessionId ? String(runtime?.getSession?.(topic.sessionId)?.agent || '') : ''
    if (engine && topicSessionLeftBehind(topic, engine)) engine = ''
    const basis = engine ? 'session' : 'next-turn'
    let harness = ''
    if (engine) {
      harness = [
        runtime.getSessionModelConfig?.(topic.sessionId)?.harness,
        topic.modelState?.harness,
        topic.chiefAgentId ? db.getAgent(topic.chiefAgentId)?.harness : '',
      ].find(h => h && resolveRuntimeEngine(h) === engine) || engine
    } else {
      const chief = pickAgentByRole(topic?.chiefAgentId || db.getSettings().chiefAgentId, 'chief', topic?.accountId)
      harness = String(pickTopicConfig(topic, chief).pick.config.harness || db.getSettings().defaultHarness || defaultHarness || 'hermes-acp')
      engine = resolveRuntimeEngine(harness)
    }
    const manifest = registry?.get?.(harness) || registry?.list?.().find(m => manifestEngine(m) === engine) || null
    const meta = manifest?._meta?.['infinite-code'] || {}
    // true, or "version" (the installed CLI version decides): worth trying, and the engine has the last word. Only an
    // explicit false rules compaction out up front.
    const compaction = meta.capabilities?.compaction === undefined ? null : meta.capabilities.compaction
    const compactMs = Number(meta.timeouts?.compactMs) > 0 ? Number(meta.timeouts.compactMs) : null
    const protocol = meta.protocol || 'acp'
    const adapter = adapterForEngine(engine)
    const harnessId = manifest?.id || harness
    let reason = ''
    if (!adapters) reason = '内核以 --no-engine 启动，没有挂载任何引擎'
    else if (!adapter || typeof adapter.compact !== 'function') reason = `引擎 ${engine} 未安装或不提供压缩接口`
    else if (protocol === 'stream-json') reason = `${harnessId} 属 stream-json 引擎：每条提示一个进程，没有常驻会话可压缩`
    else if (compaction === false) reason = `${harnessId} 不支持主动压缩上下文`
    return { basis, harness: harnessId, engine, adapter, protocol, compaction, compactMs, supported: !reason, reason }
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
    const sessionId = target.basis === 'session' ? String(topic.sessionId) : ''
    const before = topicContextFigures(topic.modelState)
    const capability = {
      topicId,
      sessionId,
      basis: target.basis,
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
      let message = '话题还没有可压缩的对话。请先给总管发消息。'
      if (topic.sessionId) {
        message = runtime?.getSession?.(topic.sessionId)
          ? '已换用其他引擎，无法压缩原会话。下一条消息会新开会话。'
          : '会话尚未恢复。请先给总管发消息，再压缩对话。'
      }
      throw compactError(message, { code: 'COMPACT_NO_SESSION', status: 409 })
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
          `压缩超时。时限 ${target.compactMs ?? '?'} 毫秒，已用 ${durationMs} 毫秒。${stopHeld
            ? '请在引擎中核实回合已结束，再在话题中点「确认已停止」。确认前暂停压缩和发送。'
            : '上下文用量未更新，请稍后重试。'}`,
          { code: 'COMPACT_TIMEOUT', status: 504, durationMs, stopUnconfirmed: stopHeld },
        )
      }
      if (/ACP session not created/i.test(msg)) {
        throw compactError('会话尚未恢复。请先给总管发消息，再压缩对话。', { code: 'COMPACT_NO_SESSION', status: 409 })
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
    const chief = pickAgentByRole(topic.chiefAgentId || db.getSettings().chiefAgentId, 'chief', topic.accountId)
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
      const update = () => db.updateTopic(topicId, { activeConfigId: config.id, modelState })
      if (migration) db.withTransaction('migration_topic_model',()=>{
        update()
        recordCatalogChoice(db,topicId,chief,directConfig)
      })
      else update()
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
    const chief = pickAgentByRole(topic.chiefAgentId || db.getSettings().chiefAgentId, 'chief', topic.accountId)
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

  // What an active builder reports on its own card (#235 progress line, #364 plan): only while the card is building.
  function reportingTodo(todoId, what) {
    const id = String(todoId ?? '').trim()
    if (!id) throw Object.assign(new Error('todoId 不能为空'), { status: 400 })
    const cur = db.getTodo(id)
    if (!cur) throw Object.assign(new Error(`Todo not found: ${id}`), { status: 404 })
    if (cur.phase !== 'building') {
      throw Object.assign(new Error(`当前任务卡处于 ${cur.phase} 阶段，仅在 building 执行中允许更新${what}`), { status: 409 })
    }
    return cur
  }

  // Lightweight targeted update + SSE broadcast.
  function writeTodoReport(id, patch) {
    const updated = db.setTodoProgress(id, { ...patch, progressUpdatedAt: clock() })
    if (!updated) throw Object.assign(new Error(`Todo not found: ${id}`), { status: 404 })
    emit('core.todo.progress', {
      todoId: updated.id,
      number: updated.number,
      progress: updated.progress,
      progressUpdatedAt: updated.progressUpdatedAt,
      ...(patch.agentTodos ? { agentTodos: updated.agentTodos } : {}),
      updatedAt: updated.updatedAt,
    })
    return updated
  }

  // #364 The whole plan is replaced. The progress line follows it, so the board, the Chief and the drawer show the
  // current step without a second call; clearing the plan leaves the line alone.
  function updateAgentTodos({ todoId, todos } = {}) {
    const cur = reportingTodo(todoId, '待办清单')
    const norm = normalizeAgentTodos(todos)
    if (!norm.ok) throw Object.assign(new Error(norm.error), { status: 400 })
    const line = agentTodosProgressLine(norm.todos)
    const updated = writeTodoReport(cur.id, { agentTodos: norm.todos, progress: line || cur.progress })
    return { todoId: updated.id, agentTodos: updated.agentTodos, progress: updated.progress, progressUpdatedAt: updated.progressUpdatedAt }
  }

  function updateTodoProgress({ todoId, progress } = {}) {
    const { id } = reportingTodo(todoId, '进展')
    const norm = normalizeTodoProgress(progress, MAX_TODO_PROGRESS_CHARS)
    if (!norm.ok) throw Object.assign(new Error(norm.error), { status: 400 })
    const updated = writeTodoReport(id, { progress: norm.progress })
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

  const {
    recordMergeStart, landBranches, settleMergedBranch, settleMergeFailure, settleNonGitCompletion,
    consumeMergeSettlementSync, unlockDependentTodos, syncWorkJournal,
  } = createMergeSettlement({
    db, runtime, clock, emit, log, mergeWorktreeBranches, worktreesRoot, cardOver,
    scheduleOutboxRetry, readDurableOutbox, withSettlementTransaction, stampSettlement, emitCollectedEvents,
    settleSupersededCardsForTodo, createAutoMergedSummaryCardSync,
  })
  const mergeTrain = createMergeTrain({
    db, clock, emit, log, mergeQueue, maxCars: mergeTrainMax(mergeTrainLimit), worktreesRoot,
    isStopping: () => shuttingDown, isDisposed: () => disposed,
    lockCard: lockTodoFinalization, unlockCard: id => inFlightMerges.delete(id),
    readMergeFacts, judgeMergeFacts, assertMergeable, runTrackedTestGate, ensureWorktreeDeps, clearLiveActivity,
    recordMergeStart, landBranches, settleMerged, settleMergeFailure, wakeManagingTopic,
  })

  // Pass tables by reference. Read late-bound and replaceable values at their original points in diagnostics.
  const {
    collectTeamSkills, listSkills, getSystemConfig, inspectProjectRepo, getAgentLoadStats,
    quotaPauseView, quotaGateSnapshot, quotaGateDiagnostics, runtimeLoad, getDiagnostics,
  } = createSystemViews({
    db, clock, dataDir, logDir, MCP_SERVER_NAME, MAINTENANCE_KV,
    runtime, bridge, doctorFn, faults, outboxConflicts,
    pickAgentByRole, listAvailableHarnesses, queuedTodosForAgent, currentWatchdogConfig,
    getAutonomy, launchCapable, loopStats, timelineKinds,
    getMcpToolsCount: () => tools.size,
    getLastAutoHealAt: () => lastAutoHealAt,
    getBootRecoveryReport: () => getBootRecoveryReport(),
    tables: {
      activeTopicRuns, activeBuilds, activeReviews, inFlightMerges, stallWatch,
      settlingRuns, parkedRuns, settledRuns, pendingReopens, restartResumes,
      detachedRows, compactingSessions, lastQuotaProbeAt,
    },
  })
  const {
    getStateSnapshot, getTodoDetail, getTodoConversation, annotateTodosForListing, resolveTodoLastErrorDiagnosis,
    collectKnownModelWindows, enrichModelStateWithContext, queuePositionMap,
    liveActivityView, unconfirmedStopView, topicStopView, sanitizeQuotaProviderForUi,
  } = createStateViews({
    db, clock, rpcView, runtime, adapters,
    activeTopicRuns, activeBuilds, activeReviews, sessionActivity, stallWatch,
    gateOwnerFor, readTodoBaseDrift, topicSessionIds, maintenanceStopView, quotaGateSnapshot, snapshotHarnesses,
  })

  // #304 Build, review and runtime-event settlement share the run tables and settlement chains above by reference.
  const { consumeBuildSettlement, executeAutoReviewAfterGate, settleLiveBuildRun } = createBuildSettlement({
    db, runtime, clock, emit, log, dataDir, drainOnStartup, isDisposed, isStopping,
    git: { commitWorktreeChanges, captureWorktreeSnapshot, readReviewBinding }, runTrackedTestGate,
    activeBuilds, activeReviews, parkedRuns, settledRuns, settlingRuns, settlingBuildMeta, pendingBuildGateCache,
    readRunSettlement, stampSettlement, scheduleOutboxRetry, emitCollectedEvents, serializeTodoSettlement,
    wakeManagingTopic, drainTodoQueue, startBuild, reviewConfirmedUi, runIndependentReview, pickReviewerForAutoReview,
    checkAutoReviewGuard,
    executionProject, ensureWorktreeDeps, readTodoBaseDrift, mergeDiffStatWithDrift, gateOwnerFor,
    materializeRunText, materializeMarkdown, readLastAssistantReply, readLastTurnToolCalls,
    buildHostDeliverySnapshotSync, syncTodoDeliveryCardWithSnapshot, syncTodoPlanCardSync,
    attachUiChangeSinceConfirm, clearPendingUiConfirmation, reusableUiConfirmation,
    releaseCooldownOnSuccess, countQuotaFailure, quotaFailureKind, syncQuotaPause, notePausedOnCard,
    resolveEffectiveModelFailure, diagnoseRunFailure, discardStaleMidRunQueue, retryInstructions, holdBuildForRetry,
    assertAdhocAgentUnchanged, requireAdhocAgent, recordTodoJournal, forgetStall, clearLiveActivity,
  })
  const { consumeReviewSettlement, executeApprovedAutoMerge, executeAutoRework, settleLiveReviewRun } = createReviewSettlement({
    db, runtime, clock, emit, log, isDisposed, isStopping,
    git: { readReviewBinding },
    activeBuilds, activeReviews, settledRuns, settlingRuns, pendingReviewNudges,
    readRunSettlement, stampSettlement, scheduleOutboxRetry, emitCollectedEvents, serializeTodoSettlement,
    wakeManagingTopic, drainTodoQueue, runIndependentReview, mergeBuild, autoReworkTodo, checkAutoReworkGuard,
    readTodoBaseDrift, materializeRunText, readLastAssistantReply,
    buildHostDeliverySnapshotSync, syncTodoDeliveryCard, syncTodoDeliveryCardWithSnapshot, attachUiChangeSinceConfirm,
    createQuestionCardSync,
    releaseCooldownOnSuccess, countQuotaFailure, quotaFailureKind, syncQuotaPause,
    resolveEffectiveModelFailure, diagnoseRunFailure, resolveTodoBuildModelInfo,
    holdBuildForRetry, recordTodoJournal, watchStall, forgetStall, clearLiveActivity,
  })
  const {
    observeSessionActivity, recordModelApplied, recordUsageUpdated, holdForUnconfirmedStop, watchdogOwnsStop,
    ownedPlanCritique, settlePlanCritique,
  } = createRuntimeEventHandlers({
    db, runtime, clock, emit, log, isDisposed, isStallHeartbeat,
    stallWatch, topicStallWatch, sessionActivity, emitLiveActivityThrottled,
    activeTopicRuns, activeBuilds, activeReviews, activePlanCritiques, watchdogStoppingRuns, rawCumulativeUsageStates,
    collectKnownModelWindows, readLastAssistantReply, buildHostDeliverySnapshotForTodo, enrichCardForRead,
    redeliver: handleRuntimeEvent,
  })

  // Restart and orphan recovery (src/core/startup-recovery.mjs). Created after the settlement factories it replays
  // through; runStartupRecovery runs once below, after the MCP tools are registered. setImmediate is looked up per call,
  // as the inline code did.
  const {
    isTrackedRun, isParkedForDeliverable, interruptOrphanedRun, confirmInterruptedStops, releaseInterruptedStop,
    runStartupRecovery, getBootRecoveryReport,
  } = createStartupRecovery({
    db, runtime, clock, emit, log, startupRecovery, drainOnStartup, isStopping, isDisposed, testAdmission,
    setImmediate: (...a) => setImmediate(...a),
    INTERRUPTIBLE_PHASES, RESTART_INTERRUPTION,
    activeTopicRuns, activeBuilds, activeReviews, activeGates, reservingBuilds, reservingReviews, cancellingTodos,
    inFlightMerges, stallWatch, settlingRuns, todoOutboxInFlight, parkedRuns,
    hasPendingTodoOutbox, acknowledgeAppliedOutbox, resolveTodoOutboxOwner, resolveTopicOutboxOwner, recordOutboxConflict,
    recordSupersededOutbox, pendingOutboxStop, retryAfterStop, serializeTodoSettlement,
    flushPendingTodoOutbox, flushPendingTopicOutbox, consumeTopicSettlementSync, consumeMergeSettlementSync,
    consumeBuildSettlement, consumeReviewSettlement, executeApprovedAutoMerge, mergeDetached,
    sweepMergeWorktrees: async () => {
      await testAdmission.waitForMergeCleanup(worktreesRoot, abortController.signal)
      if (!isStopping()) await sweepMergeCandidates(worktreesRoot)
    }, wakeManagingTopic, syncWorkJournal,
    nextDispatchId, reviewDispatchId, holdBuildForRetry, holdInvalidAssignment, requireAdhocAgent, forgetStall,
    drainTodoQueue, topicStopPending, settleTopicModelSelection,
    getAutonomy, scheduleRestartResume, reconcileAutonomyAtBoot,
    createQuestionCardSync, syncTodoPlanCardSync, syncTodoDeliveryCardWithSnapshot, buildHostDeliverySnapshotSync,
  })

  const orchestrator = {
    mcpServerName: MCP_SERVER_NAME,
    dataDir: resolve(dataDir),
    db,
    sessionContext: sid => runtime?.getSessionContext?.(sid),
    isRetiredCardSession: sid => retiredCardSessions.has(String(sid || '').trim()),
    tools: new Map(),
    getSystemConfig,
    setNotificationOrigin: notifications.setOrigin,
    notificationAddress: notifications.address,
    configureChief,
    inspectProjectRepo,
    importGithubProject,
    sendTopicMessage,
    inFlightWork,
    prepareReplacement(on) { preparingReplacement = on },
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
    updateAgentTodos,
    deleteTodoSafely,
    approveDeploy,
    startBuild,
    drainTodoQueue,
    runIndependentReview,
    mergeBuild,
    dispatchMerge,
    retryMerge,
    askUser,
    confirmPlan,
    answerQuestion,
    listCards,
    getCard,
    createCard,
    resolveCard,
    acknowledgeCards,
    putAsideCard,
    reopenCard,
    declineCard,
    setCardArchived,
    resendCardReply,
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
    externalWaits,
    tickWatchdog,
    tickQuotaGate,
    tickHostPressure: () => memoryHold.tick(),
    tickAutonomy,
    getAutonomy,
    saveAutonomy,
    resumeQuotaPause,
    releaseAgentCooldown,
    emit,
    collectTeamSkills,
    getStateSnapshot,
    tickMaintenance,
    tickMemoryProposals: memoryProposals.tick,
    runTopicAutoArchive,
    runHygieneSweep: opts => hygieneService.sweep(opts),
    flushCardHygiene: () => hygieneService.flushCards(),
    getDiagnostics,
    getModelCatalog,
    migrationCatalog: () => (registry?.list?.() || []).map(({ id }) => {
      const cached = discovery.peekEntry(id)
      return { id, state: cached?.state, models: cached?.models || [] }
    }),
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
  if (!holding()) void orchestrator.startupRecovery.then(scheduleStartupHygiene, scheduleStartupHygiene)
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
          try { emitHarnesses(m.id) } catch {}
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
  if (!holding()) discovery.start()
  return orchestrator
}
