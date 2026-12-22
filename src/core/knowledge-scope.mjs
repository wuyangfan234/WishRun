// #140 / #154. Resolve from the host's session binding, never from tool or RPC arguments.
// A null read scope means unrestricted (chief). readOnly is not an access grant.
export function memoryInScope(mem, { projectId = '', agentId = '' } = {}) {
  return mem.scope === 'global'
    || (mem.scope === 'project' && Boolean(projectId) && mem.scopeId === projectId)
    || (mem.scope === 'agent' && Boolean(agentId) && mem.scopeId === agentId)
}

export function knowledgeReadScopes(core, sid) {
  const retired = Boolean(sid && core.isRetiredCardSession?.(sid))
  const card = sid ? core.db.getTodoBySessionId(sid) : null
  const ctx = sid && !card ? core.sessionContext?.(sid) : null
  const role = String(ctx?.role || '')
  const topic = sid && !card && (!role || role === 'chief') ? core.db.getTopicBySessionId(sid) : null
  const chief = !card && (role === 'chief' || Boolean(topic))
  const review = Boolean(card && card.reviewSessionId === sid)
  const memoryReadScope = chief ? null : {
    projectId: (card ? card.projectId : role && ctx.projectId) || '',
    agentId: (card ? (review ? card.reviewerAgentId : card.agentId) : role && ctx.agentId) || '',
  }
  let documentReadScope = { role: 'none' }
  if (!retired) {
    if (card) {
      documentReadScope = { role: 'card', projectId: card.projectId || '', todoId: card.id, topicId: card.topicId || '' }
    } else if (role === 'executor') {
      documentReadScope = { role: 'executor', topicId: core.db.getExecutorTopic(sid)?.id || '' }
    } else if (chief) {
      documentReadScope = null
    } else if (role && role !== 'builder' && role !== 'reviewer' && ctx.projectId) {
      documentReadScope = { role: 'project', projectId: ctx.projectId }
    }
  }
  return { card, topic, retired, review, chief, role, memoryReadScope, documentReadScope }
}
