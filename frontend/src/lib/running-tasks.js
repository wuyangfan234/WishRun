// Maps real WishRun kernel state (activeBuilds, activeReviews, todos, projects) into RunningNow tasks.
// Pure function: never fabricates tasks, steps, or progress when the kernel has none.

/**
 * Derive a truthful current-step caption for an active todo.
 * Priority: in_progress agentTodo item -> liveActivity tool/stage -> progress summary -> fallback phase label.
 */
export function describeRunningStep(todo, kind, labels = {}) {
  // Build plans belong to the builder's write_todos checklist; review tasks show live review activity, never build items.
  if (kind !== 'review') {
    const todos = Array.isArray(todo?.agentTodos) ? todo.agentTodos : []
    const current = todos.find(item => item && item.status === 'in_progress' && String(item.content || '').trim())
    if (current) return String(current.content).trim()
  }

  const act = todo?.liveActivity && typeof todo.liveActivity === 'object' ? todo.liveActivity : null
  const stage = String(act?.stage || act?.status || '').trim()
  const tool = String(act?.activeTool || act?.currentTool || '').trim()
  const cmd = String(act?.currentCommand || act?.toolTarget || '').trim()
  if (stage === 'gate') {
    return labels.stageGate ? labels.stageGate(cmd) : (cmd || 'gate')
  }
  if (tool) {
    return labels.stageTool ? labels.stageTool(tool, cmd) : (cmd ? `${tool} · ${cmd}` : tool)
  }
  if (act?.thinking || stage === 'thinking') {
    return labels.stageThinking || 'thinking'
  }
  // todo.progress carries the builder's progress summary; review tasks with no live activity fall back to "reviewing".
  if (kind !== 'review') {
    const progress = String(todo?.progress || '').trim()
    if (progress) return progress
  }
  return kind === 'review' ? (labels.reviewing || 'reviewing') : (labels.building || 'building')
}

/**
 * Build RunningNow task rows strictly from real activeBuilds / activeReviews lists.
 * Deduplicates by todoId, preserves kernel order (builds first, then reviews), and works even when
 * an active id is not yet in the current paginated todos slice.
 */
export function buildRunningTasks({ activeBuilds = [], activeReviews = [], todos = [], projects = [], labels = {} } = {}) {
  const byId = new Map((Array.isArray(todos) ? todos : []).filter(td => td?.id).map(td => [td.id, td]))
  const projectById = new Map((Array.isArray(projects) ? projects : []).filter(p => p?.id).map(p => [p.id, p]))
  const builds = Array.isArray(activeBuilds) ? activeBuilds.filter(Boolean) : []
  const reviews = Array.isArray(activeReviews) ? activeReviews.filter(Boolean) : []
  const seen = new Set()
  const tasks = []

  const add = (id, kind) => {
    const key = String(id)
    if (!key || seen.has(key)) return
    seen.add(key)
    const todo = byId.get(key) || null
    const plan = kind === 'review' ? [] : (Array.isArray(todo?.agentTodos) ? todo.agentTodos : [])
    const total = plan.length
    const done = total > 0 ? plan.filter(item => item?.status === 'completed').length : 0
    const proj = todo?.projectId ? projectById.get(todo.projectId) : null
    const projName = proj ? (proj.displayName || proj.name || '') : ''
    const baseTitle = todo
      ? `${todo.number != null ? `#${todo.number} ` : ''}${todo.title || labels.untitledCard || key}`
      : (labels.backgroundTask ? labels.backgroundTask(kind) : key)
    const step = todo
      ? describeRunningStep(todo, kind, labels)
      : (kind === 'review' ? (labels.reviewing || 'reviewing') : (labels.building || 'building'))
    const stepWithProj = projName && !step.startsWith(projName) && total === 0
      ? `${projName} · ${step}`
      : step

    tasks.push({
      id: key,
      todoId: todo?.id || '',
      title: baseTitle,
      step: stepWithProj,
      done,
      total,
      state: 'running',
      kind,
      tag: kind === 'review' ? (labels.reviewing || 'reviewing') : (labels.building || 'building'),
    })
  }

  for (const id of builds) add(id, 'build')
  for (const id of reviews) add(id, 'review')

  return {
    tasks,
    buildCount: builds.length,
    reviewCount: reviews.length,
    totalCount: tasks.length,
  }
}
