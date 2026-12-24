// Read system configuration, project metadata and diagnostics without driving the underlying loops.
import { BRAND_NAME } from '../shared/brand.mjs'
import { RUN_TIMEOUT_MS } from '../shared/limits.mjs'
import { VERSION } from '../shared/version.mjs'
import { quotaGateStatus } from './failover.mjs'
import { inspectProjectRepoReadOnly } from './git-engine.mjs'
import { memoryRelevanceEnabled } from './memory-fts.mjs'
import { listTeamSkills } from './skill-ledger.mjs'

// #347 Storage sizes in the diagnostics answer may be this old. The capacity page (get-storage-stats) measures on demand.
const DIAGNOSTICS_SIZES_MAX_AGE_MS = 5 * 60 * 1000

export function createSystemViews({
  db, clock, logDir, MCP_SERVER_NAME, MAINTENANCE_KV,
  runtime, bridge, doctorFn, faults, outboxConflicts,
  pickAgentByRole, listAvailableHarnesses, queuedTodosForAgent, currentWatchdogConfig,
  getAutonomy, launchCapable, loopStats, timelineKinds,
  getMcpToolsCount, getLastAutoHealAt, getBootRecoveryReport,
  tables: {
    activeTopicRuns, activeBuilds, activeReviews, inFlightMerges, stallWatch,
    settlingRuns, parkedRuns, settledRuns, pendingReopens, restartResumes,
    detachedRows, compactingSessions, lastQuotaProbeAt,
  },
}) {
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

  async function inspectProjectRepo({ projectId, repoPath = '' }) {
    const project = projectId ? db.getProject(projectId) : null
    const target = repoPath || project?.repoPath
    if (!target) throw new Error('项目未配置 repoPath')
    return inspectProjectRepoReadOnly(target)
  }

  function getAgentLoadStats(agentId) {
    let inFlightBuilds = 0
    let inFlightReviews = 0
    for (const b of activeBuilds.values()) if (b.agentId === agentId) inFlightBuilds += 1
    for (const r of activeReviews.values()) if (r.agentId === agentId) inFlightReviews += 1
    return { inFlightBuilds, inFlightReviews }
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

  // #75: pause state + history for the diagnostics page.
  function quotaGateDiagnostics() {
    const settings = db.getSettings()
    const active = quotaGateSnapshot()
    const history = db.listQuotaPauseHistory(20).map(p => ({ ...p, agentName: db.getAgent(p.agentId)?.name || p.agentId }))
    const lastResume = history.find(p => p.resumedAt > 0) || null
    return {
      paused: active.length > 0,
      active,
      queuedCount: active.reduce((n, p) => n + p.queuedCount, 0),
      lastResume: lastResume ? { agentId: lastResume.agentId, agentName: lastResume.agentName, at: lastResume.resumedAt, by: lastResume.resumedBy, note: lastResume.resumeNote } : null,
      history,
      blockedTodos: db.listQuotaBlockedTodos(),
      settings: {
        quotaFailLimit: settings.quotaFailLimit,
        quotaAutoResume: settings.quotaAutoResume,
        quotaProbeIntervalMs: settings.quotaProbeIntervalMs,
      },
    }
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
      cardsBackfilled: report.cardsBackfilled?.length || 0, // #346
      cardsTruncated: report.cardsBackfilled?.filter(c => c.truncated).length || 0,
      errors: report.errors?.length || 0,
      // #64: { wakesRequeued, resumesScheduled, resumeLimitReached } from the autonomy boot step; null = switch off.
      autonomy: report.autonomy || null,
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
      mcpToolsCount: getMcpToolsCount(),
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
        lastAutoHealAt: getLastAutoHealAt(),
      },
      quotaGate: quotaGateDiagnostics(),
      // #52/#63: counts from this process's one-time boot reconciliation (null before it ran).
      startupRecovery: summarizeStartupRecovery(getBootRecoveryReport()),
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
      storage: db.storageStats({ logDir, sizesMaxAgeMs: DIAGNOSTICS_SIZES_MAX_AGE_MS }),
      // #298: task relevance of the memory home: the switch, and whether this process ranks through the FTS5 index.
      memoryRelevance: { enabled: memoryRelevanceEnabled(), index: db.memoryFtsStatus() },
    }
  }

  return {
    collectTeamSkills, getSystemConfig, inspectProjectRepo, getAgentLoadStats,
    quotaPauseView, quotaGateSnapshot, quotaGateDiagnostics, runtimeLoad, getDiagnostics,
  }
}
