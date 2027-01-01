// Workbench snapshots and task views share the kernel's live tables and per-request RPC view.
import { UNCONFIRMED_STOP_HINT, UNCONFIRMED_TOPIC_STOP_HINT, unconfirmedStopText } from '../session-runtime.mjs'
import { BRAND_NAME } from '../shared/brand.mjs'
import { CONVERSATION_BUDGET, PAGE_OVERHEAD, takeMessages, truncationNotice } from '../shared/conversation-budget.mjs'
import {
  collectModelWindowsMap,
  evaluateContextThreshold,
  parseContextUsed,
  parseContextWindow,
  resolveModelContextWindow,
} from '../shared/context-window.mjs'
import { classifyHarnessFailure } from '../shared/failure-classifier.mjs'
import { buildStateDelta, readStateDeltaRequest } from '../shared/state-delta.mjs'
import { VERSION } from '../shared/version.mjs'
import { resolveUserGate } from './cards.mjs'
import {
  MAX_QUEUED_ITEMS_IN_VIEW,
  MAX_TIMELINE_EVENT_CHARS,
  MAX_TOPIC_MESSAGES_IN_VIEW,
  SNAPSHOT_BUDGET,
  byteLen,
  clampText,
  fitSnapshotBudget,
  fitTodoDetail,
  todoCardStub,
} from './diff-budget.mjs'
import { GATE_PROGRESS_FIELDS } from './gate-runner.mjs'
import { REWORK_STREAK_THRESHOLD } from './prompts.mjs'
import { quotaCredentialFlags } from './quota-engine.mjs'
import { isTerminalPhase, TODO_PHASES } from './state-machine.mjs'

export function createStateViews({
  db, clock, rpcView, runtime, adapters,
  activeTopicRuns, activeBuilds, activeReviews, sessionActivity, stallWatch,
  gateOwnerFor, readTodoBaseDrift, topicSessionIds, maintenanceStopView, quotaGateSnapshot, snapshotHarnesses,
}) {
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
      ...Object.fromEntries(GATE_PROGRESS_FIELDS.filter(field => Number.isFinite(a[field]) && a[field] >= 0).map(field => [field, a[field]])),
    }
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
      userGate: resolveUserGate({ todo, project }),
      stall: stallView(todo.id),
      liveActivity: liveActivityView(todo.id),
      blockedBy: db.getUnmetDependencies(todo),
      reworkLimit: db.getSettings().maxAutoReworks ?? REWORK_STREAK_THRESHOLD,
      workJournal: db.listWorkJournal({ todoId: todo.id, limit: 8 }),
      journalPending: db.countPendingWorkJournal(todo.id) > 0,
      projectMode: project?.mode || 'repo',
      stopUnconfirmed: unconfirmedStopView(todo),
      ...(baseDrift ? { baseDrift } : {}),
    }
    return { todoId: todo.id, todo: fitTodoDetail(enriched) }
  }

  async function getTodoConversation({ todoId, limit = 100 }, measure = byteLen) {
    const todo = db.getTodo(todoId)
    if (!todo) throw new Error(`Todo not found: ${todoId}`)
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)))
    const buildPage = (todo.sessionId && runtime) ? runtime.messages(todo.sessionId, { limit: safeLimit, tail: true }) : null
    const reviewPage = (todo.reviewSessionId && runtime) ? runtime.messages(todo.reviewSessionId, { limit: safeLimit, tail: true }) : null
    const buildLive = (todo.sessionId && runtime?.getSession) ? (runtime.getSession(todo.sessionId)?.live || null) : null
    const reviewLive = (todo.reviewSessionId && runtime?.getSession) ? (runtime.getSession(todo.reviewSessionId)?.live || null) : null
    const data = {
      todoId: todo.id,
      sessionId: todo.sessionId,
      reviewSessionId: todo.reviewSessionId,
      totalMessages: Number(buildPage?.total || 0),
      totalReviewMessages: Number(reviewPage?.total || 0),
    }
    const parts = {
      messages: buildPage?.messages || [],
      reviewMessages: reviewPage?.messages || [],
      ...(buildLive?.running ? { live: buildLive } : {}),
      ...(reviewLive?.running ? { reviewLive } : {}),
    }
    // 预留字段名、截断说明和 RPC 包装。小段先按实扣除，剩余预算平分给大段，
    // 避免一次构建挤掉审查结论，或长篇实时输出挤掉两侧的历史。
    const metadataBytes = measure(data)
    let room = CONVERSATION_BUDGET - PAGE_OVERHEAD * 2 - metadataBytes
    let omittedBytes = (buildPage?.omittedBytes || 0) + (reviewPage?.omittedBytes || 0)
    const sizes = Object.keys(parts).map(key => ({ key, bytes: measure(parts[key]) })).sort((a, b) => a.bytes - b.bytes)
    if (room < PAGE_OVERHEAD * sizes.length) {
      // 极端旧数据中的超长标识符不能挤掉全部会话内容。
      delete data.todoId
      delete data.sessionId
      delete data.reviewSessionId
      const saved = metadataBytes - measure(data)
      omittedBytes += saved
      room += saved
    }
    for (const [index, { key, bytes }] of sizes.entries()) {
      const share = Math.floor(room / (sizes.length - index))
      const part = parts[key]
      if (bytes <= share) {
        data[key] = part
        room -= bytes
        continue
      }
      const history = Array.isArray(part)
      const page = takeMessages(history ? part.toReversed() : [part], share - 2, measure)
      data[key] = history ? page.messages.reverse() : page.messages[0]
      omittedBytes += page.omittedBytes
      room -= measure(data[key])
    }
    const omitted = (buildPage?.omittedMessages || 0) + parts.messages.length - data.messages.length
    const omittedReview = (reviewPage?.omittedMessages || 0) + parts.reviewMessages.length - data.reviewMessages.length
    return { ...data, ...truncationNotice(omitted, omittedBytes, omittedReview) }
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
    // #578 Whose workspace this is. It comes from the login, never from the page. Undefined: a workbench with one account.
    const accountId = rpcView.getStore()?.accountId
    const only = { accountId }
    const mine = row => accountId === undefined || row?.accountId === accountId
    // A browser that changed accounts may still ask for the topic or project the last person had open.
    if (view.activeTopicId && !mine(db.getTopic(view.activeTopicId))) view.activeTopicId = ''
    if (view.projectId && !mine(db.getProject(view.projectId))) view.projectId = ''
    const settings = db.getAccountSettings(accountId)
    const warnPercent = settings.contextWarnPercent
    const modelWindows = collectKnownModelWindows()
    const projectsList = db.listProjects(only)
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
      topics = db.listTopics({ includeArchived, accountId }).map(t => withWindow(t, MAX_TOPIC_MESSAGES_IN_VIEW))
      todos = db.listTodos({ includeArchived, accountId }).map(t => stateTodoView(t, ctx))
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
        termPage = db.listTodosPage({ projectId, phases: [phase], limit: todoLimit, cursor: view.todoCursor || '', projection: 'card', accountId })
        push(termPage.todos)
      } else {
        livePage = db.listTodosPage({ phases: LIVE_PHASES, limit: LIVE_TODO_CAP, projection: 'card', accountId })
        push(livePage.todos)
        termPage = db.listTodosPage({ projectId, phases: TERMINAL_PHASES, limit: todoLimit, cursor: view.todoCursor || '', projection: 'card', accountId })
        push(termPage.todos)
        if (projectId) {
          push(db.listTodosPage({ phases: TERMINAL_PHASES, limit: 100, projection: 'card', accountId }).todos.filter(t => now - Number(t.updatedAt || 0) <= RECENT_TERMINAL_MS))
        }
      }
      todos = rows.map(t => stateTodoView(t, ctx))

      const topicLimit = Math.max(1, Math.min(1000, Math.floor(Number(view.topicLimit)) || STATE_TOPIC_PAGE))
      const includeArchivedTopics = Boolean(view.includeArchivedTopics ?? view.includeArchived)
      // Live topics are one page; 「显示已归档」 adds a separate page of archived topics (an archived topic keeps its
      // old updated_at, so mixing both in one ordering would push it out of the first page).
      const tp = db.listTopicsPage({ limit: topicLimit, cursor: view.topicCursor || '', accountId })
      const ap = includeArchivedTopics ? db.listTopicsPage({ limit: topicLimit, archivedOnly: true, accountId }) : { topics: [], hasMore: false }
      const activeTopicId = String(view.activeTopicId || '') || tp.topics[0]?.id || ''
      const inPage = new Set([...tp.topics, ...ap.topics].map(t => t.id))
      const extraIds = [activeTopicId, ...rows.map(t => t.topicId)].filter(id => id && !inPage.has(id))
      // Referenced-only topics follow the archive filter (a card's badge reads a missing and an archived topic alike);
      // the active topic always comes along so an archived topic opened from search still renders.
      const extra = db.getTopicsByIds(extraIds).filter(t => mine(t) && (includeArchivedTopics || !t.archived || t.id === activeTopicId))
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
      const counts = db.countTopics(only)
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
    const agents = db.listAgents(only)
    const myRun = todoId => accountId === undefined || db.accounts.ownerOf({ todoId }) === accountId
    const snapshot = {
      brand: BRAND_NAME,
      version: VERSION,
      // The page reloads when this is no longer the account it was opened with (a sign-in in another tab).
      ...(accountId === undefined ? {} : { accountId }),
      settings,
      modelWindows,
      projects: projectsList,
      agents,
      topics,
      todos,
      todoCounts: db.todoCounts(only),
      page,
      todoQueue: db.listTodoQueue(undefined, only),
      watches: db.listTodoWatches('', { ...only, activeOnly: true }),
      schedules: db.listSchedules(only),
      quotaProviders: db.listQuotaProviders().map(sanitizeQuotaProviderForUi),
      harnesses: snapshotHarnesses(),
      activeBuilds: [...activeBuilds.keys()].filter(myRun),
      activeReviews: [...activeReviews.keys()].filter(myRun),
      // #130: maintenance sessions (memory tidy-up, harness probes) whose engine turn is unconfirmed; [] when none.
      maintenanceStopUnconfirmed: accountId ? [] : maintenanceStopView(),
      // #75: live quota pauses (one per paused agent): reason, agent, pausedAt, untilMs (ETA), queuedCount.
      quotaPauses: accountId === undefined ? quotaGateSnapshot() : quotaGateSnapshot().filter(p => agents.some(a => a.id === p.agentId)),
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

  return {
    getStateSnapshot, getTodoDetail, getTodoConversation, annotateTodosForListing, resolveTodoLastErrorDiagnosis,
    collectKnownModelWindows, enrichModelStateWithContext, queuePositionMap,
    liveActivityView, unconfirmedStopView, topicStopView, sanitizeQuotaProviderForUi,
  }
}
