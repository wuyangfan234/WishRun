// Entry point for infinite-code native multi-agent core engine.
import { failure as remoteFailure } from './remote-access/common.mjs'
import { endCommandsWithCard } from './card-stop.mjs'
import { createOrchestrator, MCP_SERVER_NAME } from './orchestrator.mjs'
import { createSelfUpdater } from './self-update.mjs'
import { createUpdateChecker } from './update-check.mjs'

export { MCP_SERVER_NAME, createOrchestrator } from './orchestrator.mjs'
export * from './state-machine.mjs'
export * from './diff-budget.mjs'
export * from './db.mjs'
export * from './git-engine.mjs'
export * from './gate-runner.mjs'
export * from './failover.mjs'
export * from './schedule-engine.mjs'
export * from './quota-engine.mjs'
export * from './prompts.mjs'
export * from './document-index.mjs'
export * from './skill-ledger.mjs'
export * from './text-deliverable.mjs'
export * from './cards.mjs'
export * from './mcp-tools.mjs'

export function createCoreEngine({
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
  // #360 the running event loop pulse, and how the previous kernel run ended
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
  testGateTimeoutMs = undefined,
  testAdmission = undefined,
  mergeTrainLimit = undefined,
  startupRecovery = true,
  drainOnStartup = true,
  quotaProbe = null,
  // #91 wrapped-failure probe; null/{} keep the orchestrator defaults. Tests pass a stub so a run failure never
  // probes the host's real provider accounts.
  quotaExhaustionProbe = null,
  wrappedFailureProbe = {},
  logDir = '',
  logRotateBytes = undefined,
  harnessAutoProbe = false,
  discoverHarnessFn = undefined,
  updateFetch = undefined,
  // #377 Overrides for tests: the in-app update must never reach launchd or the real releases directory from there.
  selfUpdate = {},
  hygiene = null,
  // #133 Host env/home for the shared Hermes profile selection (catalog, quota reads, error hints).
  discoveryEnv = undefined,
  discoveryHome = undefined,
  harnessWatchIntervalMs = undefined,
  harnessUpdateFetch = undefined,
  harnessUpdateExec = undefined,
  harnessUpdateTimeoutMs = undefined,
  // Opt-in automatic compaction of Chief topics (createOrchestrator autoCompact); off unless the caller turns it on.
  autoCompact = false,
  autoCompactCooldownMs = undefined,
  // #417 createOrchestrator acpIdleCloseMs; off unless the caller sets it, as main.mjs does.
  acpIdleCloseMs = undefined,
  // #426 createOrchestrator readHostPressure; off unless the caller passes one, as main.mjs does.
  readHostPressure = null,
  hostPressureConfirmMs = undefined,
} = {}) {
  const orchestrator = createOrchestrator({
    dataDir,
    coreDb,
    workspaceDir,
    runtime,
    bridge,
    registry,
    adapters,
    defaultHarness,
    emitEvent,
    doctorFn,
    faults,
    pulse,
    lastExit,
    log,
    schedulePollMs,
    watchdogPollMs,
    stallStopTimeoutMs,
    firstResponseTimeoutMs,
    probeToolActivity,
    hermesErrorLogPath,
    clock,
    testGateTimeoutMs,
    testAdmission,
    mergeTrainLimit,
    startupRecovery,
    drainOnStartup,
    quotaProbe,
    quotaExhaustionProbe,
    wrappedFailureProbe,
    logDir,
    logRotateBytes,
    harnessAutoProbe,
    discoverHarnessFn,
    hygiene,
    discoveryEnv,
    discoveryHome,
    ...(harnessWatchIntervalMs === undefined ? {} : { harnessWatchIntervalMs }),
    ...(harnessUpdateFetch === undefined ? {} : { harnessUpdateFetch }),
    ...(harnessUpdateExec === undefined ? {} : { harnessUpdateExec }),
    ...(harnessUpdateTimeoutMs === undefined ? {} : { harnessUpdateTimeoutMs }),
    autoCompact,
    ...(autoCompactCooldownMs === undefined ? {} : { autoCompactCooldownMs }),
    acpIdleCloseMs,
    readHostPressure,
    hostPressureConfirmMs,
  })
  endCommandsWithCard({ orchestrator, runtime })

  const updateChecker = createUpdateChecker({
    dataDir, getEnabled: () => orchestrator.db.getSettings().updateCheckEnabled, fetchImpl: updateFetch, now: clock,
  })
  // #377 The most recently active conversation with the administrator's Chief. A topic with an executor of its own is not one.
  async function sendToChief(content) {
    const [topic] = orchestrator.db.listTopics({ accountId: '' }).filter(t => !t.executorAgentId).sort((a, b) => b.updatedAt - a.updatedAt)
    if (!topic) throw Object.assign(new Error('没有可用的总管话题。请先复制诊断信息，新建话题后再发'), { status: 409, code: 'SELF_UPDATE_REFUSED' })
    const { queued = false, queuePaused = false } = await orchestrator.sendTopicMessage({ topicId: topic.id, content })
    return { topicId: topic.id, title: topic.title, queued, queuePaused }
  }
  const selfUpdater = createSelfUpdater({
    dataDir: orchestrator.dataDir, getUpdate: updateChecker.getStatus, inFlight: orchestrator.inFlightWork, sendToChief, log, now: clock, ...selfUpdate,
  })
  const hostListeners = new Set()
  return {
    onAllowedHosts(fn) { hostListeners.add(fn); return () => hostListeners.delete(fn) },
    mcpServerName: MCP_SERVER_NAME,
    dataDir: orchestrator.dataDir,
    db: orchestrator.db,
    tools: orchestrator.tools,
    orchestrator,
    updateChecker,
    selfUpdater,
    async dispatchRpc(name, ...args) {
      // User only: no MCP tool leads here.
      if (name === 'get-self-update') return selfUpdater.getStatus()
      if (name === 'self-update-action') return selfUpdater.act(args[0])
      if (name !== 'save-settings') return orchestrator.dispatchRpc(name, ...args)
      const { updateCheckEnabled: before, allowedHosts: oldHosts } = orchestrator.db.getSettings()
      const patch = args[0]
      if (patch?.allowedHosts !== undefined && patch.expectedAllowedHosts !== undefined && patch.expectedAllowedHosts !== oldHosts) {
        throw remoteFailure('stale', 409)
      }
      try {
        return await orchestrator.dispatchRpc(name, ...args)
      } finally {
        // The write can commit even when building the caller's paginated snapshot fails.
        const { updateCheckEnabled, updatedAt, allowedHosts } = orchestrator.db.getSettings()
        if (allowedHosts !== oldHosts) for (const fn of hostListeners) fn(allowedHosts)
        updateChecker.setEnabled(updateCheckEnabled)
        if (updateCheckEnabled !== before) {
          try { emitEvent('core.settings.updated', { updateCheckEnabled, updatedAt }) }
          catch { log?.warn?.('[core] settings broadcast failed') }
        }
      }
    },
    handleRuntimeEvent: orchestrator.handleRuntimeEvent,
    tickSchedules: orchestrator.tickSchedules,
    tickWatchdog: orchestrator.tickWatchdog,
    tickQuotaGate: orchestrator.tickQuotaGate,
    beginShutdown: orchestrator.beginShutdown,
    dispose() {
      updateChecker.stop()
      void selfUpdater.stop()
      return orchestrator.dispose()
    },
    // #52: settled report of the one-time startup reconciliation + queue drain (never rejects).
    startupRecovery: orchestrator.startupRecovery,
  }
}
