// Entry loops (#305): the periodic work the orchestrator's poll timers drive, moved out of the orchestrator unchanged.
// Two independent factories with their own state, created once per orchestrator instance:
//   createAutonomyLoops     #64 autonomy loops — loop settings in kv_state, loop statistics, per-loop pending maps
//                           (the startup recovery reads them).
//   createDailyMaintenance  #59 daily maintenance and the #150 startup hygiene sweep — the maintenance record in
//                           kv_state and the one delayed startup-sweep timer, cancelled by the orchestrator on shutdown.
// The orchestrator keeps the run tables, the poll timers and the shutdown flag and passes them in by reference
// (isStopping() reads the current flag). Timers and the wall clock are injected too; neither factory touches the
// global timer functions or Date.now.
import { RUN_TIMEOUT_MS } from '../shared/limits.mjs'
import { clampText } from './diff-budget.mjs'
import { quotaGateStatus } from './failover.mjs'
import { count, timestamp, dailySummary, hygieneSummary } from './maintenance-report.mjs'
import { compactHygieneReport } from './hygiene.mjs'
import { buildAutomatedWakePrompt } from './prompts.mjs'
import { isTerminalPhase } from './state-machine.mjs'

export function createAutonomyLoops({
  db, clock, emit, log, drainOnStartup, isStopping, RESTART_INTERRUPTION,
  activeTopicRuns, stoppingTopics, activeBuilds, activeReviews, inFlightMerges, mergeQueue, settlingRuns, stallWatch,
  topicStopPending, topicCompacting, hasPendingTopicOutbox, settleTopicModelSelection,
  sendTopicMessage, wakeCarrier, cancelQueuedWakeCopy, wakeManagingTopic,
  gateOwnerFor, readTodoBaseDrift, isSessionUnsettled, startBuild, runIndependentReview, drainTodoQueue,
  pickAgentByRole, syncQuotaPause, quotaPauseForTodo, confirmInterruptedStops, isReviewHeld,
}) {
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

  // Only the chief owns activeRunId and pending topic model selections.
  function settleTopicTurn(topicId, active, patch = {}) {
    return active?.executor
      ? db.updateTopic(topicId, { running: false, ...patch })
      : settleTopicModelSelection(topicId, { running: false, activeRunId: '', ...patch })
  }

  // ---- wake ledger ----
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
    if (!await sendLedgeredWake(row, topic, prompt, { originRunId })) return null
    return { topicId: topic.id, trigger, wakeKey: key, wakeId: row.id }
  }

  async function sendLedgeredWake(row, topic, prompt, { originRunId = '', resendLimit = 0 } = {}) {
    let attempted = false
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
      }, () => {
        attempted = db.updateWakeLog(row.id, { attempts: row.attempts + 1, attemptedAt: clock() }, { from: 'pending' })
        if (attempted && resendLimit) {
          cancelQueuedWakeCopy(topic.id, row.id)
          if (row.todoId) noteCard(row.todoId, `唤醒补发：上次投递未被处理，第 ${row.attempts + 1}/${resendLimit} 次投递（${row.trigger}）`, { kind: 'autonomy.wake.resent', wakeKey: row.wakeKey })
        }
        return attempted
      })
      // Launched now → delivered. Queued behind a running turn → stays pending; the resend pass marks it delivered
      // once the turn that carries it is under way (wakeCarrier).
      if (res && !res.queued) db.updateWakeLog(row.id, { status: 'delivered' }, { from: 'pending' })
    } catch (err) {
      log?.warn?.('[core] autopilot wake failed', { topicId: topic.id, todoId: row.todoId, wakeKey: row.wakeKey, error: String(err?.message || err) })
    }
    return attempted
  }

  // Resend pass. A pending row older than wakeResendMs (≥ the 120 s handle: no call that could still be delivering
  // it is alive) is sent again with the same key while the Chief is idle; attempts reaching wakeMaxAttempts → dropped
  // with one timeline line. A card that left the wake's phase settles it; a topic switched off AUTO drops it.
  let topicsRepaired = false
  const WAKE_SCAN_LIMIT = 200
  const WAKE_RESEND_LIMIT = 8
  let wakeCursor = null
  async function tickWakeLedger(now, a) {
    if (!topicsRepaired) { // #431 once per process: a finished card gets no further wake that would repair it
      topicsRepaired = true
      db.repairTodoTopics()
    }
    let resent = 0
    let settled = 0
    let dropped = 0
    // Blocked rows consume scan budget, not resend budget. The extra row only tells us whether to wrap.
    const rows = db.listWakeLog(WAKE_SCAN_LIMIT + 1, { status: 'pending', before: wakeCursor })
    wakeCursor = null
    for (const [index, row] of rows.entries()) {
      if (isStopping()) break
      if (index === WAKE_SCAN_LIMIT || resent >= WAKE_RESEND_LIMIT) {
        const { createdAt, id } = rows[index - 1]
        wakeCursor = { createdAt, id }
        break
      }
      if (!row.wakeKey) continue
      if (wakeCarrier(row.id)) { // launched from the topic queue or by a failover relaunch: under way
        db.updateWakeLog(row.id, { status: 'delivered' }, { from: 'pending' })
        continue
      }
      if (now - Number(row.attemptedAt || row.createdAt || 0) < a.wakeResendMs) continue
      const isTopicWake = !String(row.todoId || '').trim()
      const todo = isTopicWake ? null : db.getTodo(row.todoId)
      const topic = db.getTopic(row.topicId)
      const topicLost = Boolean(todo && !topic) // #431
      if (!topicLost && ((!isTopicWake && !todo) || !topic || !topic.autopilot || topic.archived)) {
        db.updateWakeLog(row.id, { status: 'dropped' }, { from: 'pending' })
        dropped += 1
        continue
      }
      if (todo && row.phase && todo.phase !== row.phase) {
        db.updateWakeLog(row.id, { status: 'settled' }, { from: 'pending' })
        settled += 1
        continue
      }
      if (topicLost) { // a row of its own for the topic that takes over; without one the card gets a timeline line
        db.updateWakeLog(row.id, { status: 'dropped' }, { from: 'pending' })
        if (await wakeManagingTopic(todo, row.trigger, row.summary, { wakeKey: row.wakeKey, wokenTopicId: row.topicId })) resent += 1
        else dropped += 1
        continue
      }
      // Pause resend countdown cleanly while Chief is quota-paused or user paused the topic queue.
      const chiefForTopic = pickAgentByRole(topic.chiefAgentId || db.getSettings().chiefAgentId, 'chief', topic.accountId)
      if (chiefForTopic && syncQuotaPause(chiefForTopic, now)) continue
      if (topic.queuePaused) continue
      if (row.attempts >= a.wakeMaxAttempts) {
        db.updateWakeLog(row.id, { status: 'dropped' }, { from: 'pending' })
        if (todo) noteCard(todo.id, `唤醒总管已投递 ${row.attempts} 次仍未被处理（${row.trigger}），停止补发，需人工介入`, { kind: 'autonomy.wake.dropped', wakeKey: row.wakeKey })
        dropped += 1
        continue
      }
      if (!chiefIdle(topic)) continue
      let prompt
      if (todo) {
        const project = db.getProject(todo.projectId)
        const agentName = todo.agentId ? (db.getAgent(todo.agentId)?.name || '') : ''
        const resendDrift = (row.trigger === 'merged' || row.trigger === 'completed' || isTerminalPhase(todo.phase))
          ? null
          : await readTodoBaseDrift(todo, project)
        prompt = buildAutomatedWakePrompt({ trigger: row.trigger, todo, project, detail: row.summary, agentName, baseDrift: resendDrift })
      } else {
        prompt = `[infinite-code 定时唤醒补发 | ${row.trigger}]\n${row.summary || '请跟进本话题定时任务。'}`
      }
      if (await sendLedgeredWake(row, topic, prompt, { resendLimit: a.wakeMaxAttempts })) resent += 1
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
    if (isStopping() || !res || res.duplicate) return 'not_sent'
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
      if (isStopping()) break
      for (const t of db.listTodos({ phase })) {
        if (isStopping()) break
        const owner = gateOwnerFor(t)
        if (phase === 'confirm' && owner !== 'chief') continue
        if (phase === 'failed') {
          const isGateFail = Boolean(t.testGate?.executed && t.testGate.exitCode !== 0)
          if (!isGateFail || t.quotaBlockedAt || restartInterruption(t)) continue
        }
        if (t.question && !t.question.answeredAt) continue // waiting for the user's answer, not for the Chief
        if (isReviewHeld(t.id)) continue // #426 its review starts by itself once the host has memory again
        // #492 Waiting tickets have no merge lock yet, but aren't stuck at a gate. The kernel advances
        // the queue and either merges the card or wakes the Chief with the outcome.
        if (activeBuilds.has(t.id) || activeReviews.has(t.id) || inFlightMerges.has(t.id)
          || settlingRuns.has(t.id) || mergeQueue?.find?.(t.id)) continue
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
      if (isStopping()) break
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
  function noteHealedForReopen(todoId, from, now, meta = null) {
    if (loopOn('healReopen')) {
      pendingReopens.set(String(todoId), {
        from: from === 'reviewing' ? 'reviewing' : 'building',
        healedAt: now,
        ...(meta?.autoReview ? { autoReview: true } : {}),
        ...(meta?.autoRework ? { autoRework: true, ...(meta.autoReworkMeta ? { autoReworkMeta: meta.autoReworkMeta } : {}) } : {}),
      })
    }
    return todoId
  }

  function reviewerQuotaPaused(todo) {
    const project = db.getProject(todo.projectId)
    const reviewer = pickAgentByRole(todo.reviewerAgentId || project?.reviewerAgentId || '', 'reviewer', project?.accountId)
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
      if (isStopping()) break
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
        let reopenRes = null
        if (p.from === 'reviewing') {
          reopenRes = await runIndependentReview({
            todoId,
            ...(p.autoReview ? { caller: 'kernel', autoReview: true, autoReviewRecovery: 'heal_reopen' } : {}),
          })
        } else {
          reopenRes = await startBuild({
            todoId,
            fresh: n > 1 || isSessionUnsettled(t.sessionId),
            caller: 'kernel',
            auto: true,
            extraPrompt: '[自动重开] 上一轮执行会话长时间静默，已被停滞看门狗停止。请先检查工作树当前状态，再继续完成任务；不要重复已完成的步骤。',
            ...(p.autoRework ? { autoRework: true, autoReworkMeta: p.autoReworkMeta || null, autoReworkRecovery: 'heal_reopen' } : {}),
          })
        }
        if (isStopping()) break
        pendingReopens.delete(todoId)
        if (!reopenRes?.guardBlocked) reopened += 1
      } catch (err) {
        if (isStopping()) break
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
    let autoReview = Boolean(entry.autoReview)
    if (!autoReview && interruptedPhase === 'reviewing') {
      const tl = todo.timeline || []
      for (let i = index - 1; i >= 0; i -= 1) {
        if (tl[i]?.kind === 'review.start') {
          autoReview = Boolean(tl[i].autoReview)
          break
        }
      }
    }
    const autoRework = interruptedPhase === 'building' && Boolean(entry.autoRework)
    const autoReworkMeta = autoRework ? (entry.autoReworkMeta || null) : null
    restartResumes.set(todo.id, {
      interruptedAt: at,
      error: entry.error,
      interruptedPhase,
      attempt,
      dueAt: at + attempt * a.restartResumeBaseMs,
      ...(autoReview ? { autoReview: true } : {}),
      ...(autoRework ? { autoRework: true, ...(autoReworkMeta ? { autoReworkMeta } : {}) } : {}),
    })
    return 'scheduled'
  }

  async function tickRestartResume(now, a) {
    let resumed = 0
    for (const [todoId, s] of [...restartResumes.entries()]) {
      if (isStopping()) break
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
          const revRes = await runIndependentReview({
            todoId,
            reviewerAgentId: t.reviewerAgentId || '',
            caller: 'kernel',
            ...(s.autoReview ? { autoReview: true, autoReviewRecovery: 'restart_resume' } : {}),
          })
          if (isStopping()) break
          restartResumes.delete(todoId)
          if (!revRes?.guardBlocked) resumed += 1
        } catch (err) {
          if (isStopping()) break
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
        const buildRes = await startBuild({
          todoId,
          fresh: false,
          caller: 'kernel',
          auto: true,
          restart: true,
          ...(s.autoRework ? { autoRework: true, autoReworkMeta: s.autoReworkMeta || null, autoReworkRecovery: 'restart_resume' } : {}),
        })
        if (isStopping()) break
        restartResumes.delete(todoId)
        if (!buildRes?.guardBlocked) resumed += 1
      } catch (err) {
        if (isStopping()) break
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
    if (isStopping()) return { started: started.length, waiting: detachedRows.size }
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
    if (isStopping() || !launchCapable || autonomyTickInFlight) return idle
    const a = getAutonomy()
    if (!a.enabled) return idle
    autonomyTickInFlight = true
    const out = { ran: true }
    const step = async (name, fn) => {
      if (isStopping()) return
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

  return {
    getAutonomy, saveAutonomy, wakeLedgerActive, timelineKinds, chiefIdle, settleTopicTurn, deliverLedgeredWake,
    noteHealedForReopen, scheduleRestartResume, openDrainHandle, drainHandleEnded, reconcileAutonomyAtBoot, tickAutonomy,
    launchCapable, loopStats, pendingReopens, restartResumes, detachedRows,
  }
}

// ── #59 daily maintenance and the #150 startup hygiene sweep ─────────────────────────────────────────────────────
// The maintenance pass rides the orchestrator's schedule poll timer (no thread / timer of its own); the startup sweep is
// one delayed timer this factory owns and the orchestrator cancels on shutdown. The orchestrator assembles the hygiene
// service with its run tables and passes it in. setTimeout / clearTimeout schedule and cancel the startup sweep;
// wallClock() only measures how long a maintenance pass took (the business clock() may be pinned by tests).

// At most once per MAINTENANCE_EVERY_MS (persisted in kv_state, so restarts don't re-run it): topic auto-archive,
// then the retention cleanup.
const MAINTENANCE_EVERY_MS = 24 * 60 * 60 * 1000
export const MAINTENANCE_KV = 'maintenance.daily'
const HYGIENE_STARTUP_MIN_GAP_MS = 60 * 60 * 1000
// #439 How long the settled past of a run is kept. The kernel side goes first and well before its receipt.
const KERNEL_RETENTION_MS = 14 * 24 * 60 * 60 * 1000
const RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
// #612 Terminal-session messages compaction retention (default 7 days; 0/off = rollback switch disabled).
export const DEFAULT_KERNEL_MESSAGE_RETENTION_DAYS = 7
const DISABLE_SENTINELS = new Set(['0', 'off', 'false', 'none', 'null'])

export function resolveKernelMessageRetentionDays(env = process.env, explicit = undefined) {
  const raw = explicit !== undefined ? explicit : env?.INFINITE_CODE_KERNEL_MESSAGE_RETENTION_DAYS
  if (raw === false || raw === 0) return 0
  if (raw === undefined || raw === null) return DEFAULT_KERNEL_MESSAGE_RETENTION_DAYS
  const text = String(raw).trim().toLowerCase()
  if (!text) return DEFAULT_KERNEL_MESSAGE_RETENTION_DAYS
  if (DISABLE_SENTINELS.has(text)) return 0
  const n = Math.floor(Number(text))
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_KERNEL_MESSAGE_RETENTION_DAYS
  return Math.max(1, Math.min(365, n))
}

export function resolveKernelVacuumMode(env = process.env, explicit = undefined) {
  const raw = explicit !== undefined ? explicit : env?.INFINITE_CODE_KERNEL_VACUUM
  if (raw === false || raw === 0) return 'off'
  if (raw === undefined || raw === null) return 'auto'
  const text = String(raw).trim().toLowerCase()
  if (!text || text === '1' || text === 'true' || text === 'auto') return 'auto'
  if (DISABLE_SENTINELS.has(text)) return 'off'
  if (text === 'incremental' || text === 'full') return text
  return 'auto'
}

export function createDailyMaintenance({
  db, runtime, clock, wallClock, setTimeout, clearTimeout, emit, log, isStopping, hygiene, hygieneService, activeTopicRuns,
  syncWorkJournal, runLogRetention, env = process.env, kernelMessageRetentionDays, kernelVacuumMode,
}) {
  let maintenanceInFlight = false

  // The recorded cutoff belongs to this run. Today's retention setting and manual cleanups may differ.
  function lastDailyRetention(report) {
    if (!report || typeof report !== 'object' || Array.isArray(report)) return null
    const retention = report.retention
    const reasons = retention?.documentsSkippedReasons
    let documentsSkippedReasons = null
    if (reasons && typeof reasons === 'object' && !Array.isArray(reasons)) {
      documentsSkippedReasons = {}
      for (const key of ['meta_unreadable', 'pinned', 'manual_note', 'active_todo', 'active_topic', 'referenced', 'batch_limit']) {
        const n = count(reasons[key])
        if (n != null) documentsSkippedReasons[key] = n
      }
    }
    return {
      at: timestamp(report.at),
      scope: 'workspace_expired_documents',
      cutoff: timestamp(retention?.cutoff),
      documentsDeleted: count(retention?.documentsDeleted),
      documentsBytesFreed: count(retention?.documentsBytesFreed),
      documentsSkipped: count(retention?.documentsSkipped),
      documentsSkippedReasons,
    }
  }

  function dailyStatus() {
    const report = db.getKv(MAINTENANCE_KV, null)
    // Before per-step counts were persisted, only a sweep from this exact daily pass can fill them in.
    const last = db.getKv('hygiene.last', null)
    const sameRun = last?.reason === 'daily' && last.at === report?.at && timestamp(last.at)
    const daily = sameRun && !report?.hygiene?.backups ? { ...report, hygiene: { ...last, ...report.hygiene } } : report
    return { lastDailyRetention: lastDailyRetention(report), dailyMaintenance: dailySummary(daily, MAINTENANCE_EVERY_MS), hygiene: last }
  }

  async function previewSpace() {
    const now = clock()
    const sweep = compactHygieneReport(await hygieneService.sweep({ dryRun: true, reason: 'preview', now }))
    if (!sweep?.ran) return { busy: true }
    return {
      ...hygieneSummary(sweep), at: now, logs: sweep.logs?.summary,
      retention: db.previewAttachmentCleanup(now),
    }
  }

  let hygieneStartupTimer = null
  function scheduleStartupHygiene() {
    const delay = Number(hygiene?.startupDelayMs)
    if (!Number.isFinite(delay) || delay < 0 || isStopping()) return
    hygieneStartupTimer = setTimeout(() => {
      hygieneStartupTimer = null
      if (isStopping()) return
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
      for (const [accountId, own] of Map.groupBy(archived, a => db.accounts.ownerOf({ topicId: a.id }))) {
        emit('core.topic.auto_archived', { accountId, topicIds: own.map(a => a.id), days, at: now })
      }
    }
    return { enabled: Boolean(s.topicAutoArchive), days, dryRun, candidates: candidates.length, archived }
  }

  // #439 kernel.sqlite had no retention at all. Three steps, ORDER MATTERS:
  //   1. runInputsCleared   prompts that the session's messages hold as well     (kernel.sqlite)
  //   2. outboxDeleted      settlement_outbox rows applied long ago              (kernel.sqlite)
  //   3. receiptsDeleted    applied_settlements of runs step 2 has let go        (infinite-code.sqlite)
  // INVARIANT: a receipt never goes before its outbox row, or a restore check reports the run as a lost result. So step 3
  // runs only after both kernel steps succeeded, and only with the list of rows they left. Any failure on that side, the
  // reading of the list included, leaves every receipt alone until the next pass. Nothing here awaits: no turn can settle
  // between the steps.
  function runKernelRetention(now) {
    if (typeof runtime?.pruneAppliedOutbox !== 'function') return { skipped: 'no-runtime' }
    const report = {}
    const errors = {}
    const step = (name, run) => {
      try {
        report[name] = run()
      } catch (err) {
        errors[name] = String(err?.message || err).slice(0, 200)
      }
    }
    step('runInputsCleared', () => runtime.clearOldRunInputs({ olderThanMs: KERNEL_RETENTION_MS, now }))
    step('outboxDeleted', () => runtime.pruneAppliedOutbox({ olderThanMs: KERNEL_RETENTION_MS, now }))
    let kernelOutboxRunIds = null // the run ids themselves; an empty list is a success, null means it was not read
    if (Object.keys(errors).length === 0) {
      step('outboxKept', () => {
        const ids = runtime.listOutboxRunIds()
        kernelOutboxRunIds = ids
        return ids.length
      })
    }
    if (Object.keys(errors).length === 0 && Array.isArray(kernelOutboxRunIds)) {
      step('receiptsDeleted', () => db.pruneAppliedSettlements({ olderThanMs: RECEIPT_RETENTION_MS, now, kernelOutboxRunIds }))
    } else {
      report.receiptsSkipped = 'kernel-side-failed'
    }
    // #612 Step 4: compact oversized fields in messages of demonstrably terminal sessions (>7–14d, rollbackable).
    // Runs after clearOldRunInputs so user messages keep matching runs.input until run inputs are cleared, and after
    // receiptsDeleted so any error here never disturbs the #439 outbox-before-receipts invariant.
    if (
      typeof runtime?.compactOldMessages === 'function'
      && typeof db?.listTerminalSessionIds === 'function'
      && typeof db?.listActiveSessionIds === 'function'
      && !errors.runInputsCleared
    ) {
      const msgDays = resolveKernelMessageRetentionDays(env, kernelMessageRetentionDays)
      if (msgDays === 0) {
        report.messagesRetentionDisabled = true
      } else {
        try {
          const terminalSessionIds = db.listTerminalSessionIds()
          const protectedSessionIds = db.listActiveSessionIds()
          const res = runtime.compactOldMessages({
            olderThanMs: msgDays * 24 * 60 * 60 * 1000,
            now,
            terminalSessionIds,
            protectedSessionIds,
          })
          if (res && (res.compacted > 0 || res.bytesFreed > 0)) {
            report.messagesCompacted = res.compacted
            report.messagesBytesFreed = res.bytesFreed
          }
        } catch (err) {
          errors.messagesCompacted = String(err?.message || err).slice(0, 200)
        }
      }
    }
    // #612 Step 5: incremental page reclamation (or guarded one-time upgrade VACUUM on legacy auto_vacuum=0 DBs).
    if (typeof runtime?.reclaimSpace === 'function') {
      const vacMode = resolveKernelVacuumMode(env, kernelVacuumMode)
      if (vacMode === 'off') {
        report.vacuumDisabled = true
      } else {
        try {
          const vac = runtime.reclaimSpace({ mode: vacMode })
          if (vac && vac.pagesReclaimed > 0) {
            report.vacuumMode = vac.mode
            report.vacuumPagesReclaimed = vac.pagesReclaimed
            report.vacuumBytesReclaimed = vac.bytesReclaimed
          }
        } catch (err) {
          errors.vacuum = String(err?.message || err).slice(0, 200)
        }
      }
    }
    if (Object.keys(errors).length) report.errors = errors
    log?.[report.errors ? 'warn' : 'info']?.('[core] kernel retention', report)
    return report
  }

  async function tickMaintenance(now = clock()) {
    if (isStopping() || maintenanceInFlight) return { ran: false }
    const last = db.getKv(MAINTENANCE_KV, null)
    const lastAt = Number(last?.at || 0)
    if (lastAt && now >= lastAt && now - lastAt < MAINTENANCE_EVERY_MS) return { ran: false, lastAt }
    // Check before the synchronous retention pass, or a colliding sweep would lose its counts on retry.
    if (hygieneService.running) return { ran: false, reason: 'hygiene-in-flight', at: now }
    maintenanceInFlight = true
    try {
      const started = wallClock()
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
      // archived, expired wake_log / memory tokens / documents / todo_run_log, unreferenced expired attachments);
      // it rides the same tick.
      let retention
      try {
        retention = db.runRetentionCleanup(runLogRetention === undefined ? { now } : { now, runLogRetention })
        if (retention?.runLogRetention && (retention.runLogRetention.rowsDeleted > 0 || retention.runLogRetention.capped || retention.runLogRetention.skipped)) {
          const r = retention.runLogRetention
          log?.info?.('[core] todo_run_log retention', {
            enabled: r.enabled,
            ...(r.skipped ? { skipped: r.skipped } : {}),
            retentionDays: r.retentionDays,
            maxRowsPerCard: r.maxRowsPerCard,
            maxBytesPerCard: r.maxBytesPerCard,
            batches: r.batches,
            cardsPruned: r.cardsPruned,
            cardsEmptied: r.cardsEmptied,
            rowsDeleted: r.rowsDeleted,
            bytesFreed: r.bytesFreed,
            capped: r.capped,
          })
        }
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
      // #439: after the check above, so a pass that is going to be repeated does not prune twice.
      const kernelRetention = runKernelRetention(now)
      // #142: lightweight read-only memory governance stats (never mutates memories or wakes the lead).
      let memoryGovernance
      try {
        memoryGovernance = db.memoryGovernanceStats({ now })
      } catch (err) {
        memoryGovernance = { error: String(err?.message || err).slice(0, 200) }
      }
      const report = {
        at: now,
        ms: wallClock() - started,
        topicArchive: { ...topicArchive, archived: (topicArchive.archived || []).length },
        retention,
        logs: swept?.logs || { skipped: swept?.reason || swept?.error || 'not-run' },
        hygiene: swept?.ran
          ? { reason: swept.reason, ...hygieneSummary(swept) }
          : { error: swept?.error || swept?.reason || 'not-run' },
        kernelRetention,
        memoryGovernance,
      }
      db.setKv(MAINTENANCE_KV, report)
      return { ran: true, ...report }
    } finally {
      maintenanceInFlight = false
    }
  }

  function cancelStartupHygiene() {
    if (hygieneStartupTimer) {
      clearTimeout(hygieneStartupTimer)
      hygieneStartupTimer = null
    }
  }

  return { dailyStatus, previewSpace, scheduleStartupHygiene, cancelStartupHygiene, runTopicAutoArchive, tickMaintenance }
}
