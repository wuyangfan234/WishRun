// #423 What an Agent is doing right now, for the status on its card in the phone's team page. Pure, so node --test can
// import it. Every value comes from the state snapshot.
import { BLOCKED_STATES, harnessState } from './harness-matrix.js'

/**
 * `{ kind, count, engine }`, the most telling one first:
 * - running: `count` cards it builds or reviews plus topics it leads that are answering now;
 * - fault: no route of its own has a usable engine, `engine` is the first route's state (needs-auth, error …);
 * - cooling: a route is resting after a limit or a failure;
 * - idle.
 */
export function agentStatus(agent, state, now = Date.now()) {
  const { todos = [], topics = [], activeBuilds = [], activeReviews = [], harnesses = [], settings } = state || {}
  const cards = todos.filter(t => (activeBuilds.includes(t.id) && t.agentId === agent.id)
    || (activeReviews.includes(t.id) && t.reviewerAgentId === agent.id)).length
  const talks = topics.filter(t => t.running && (t.chiefAgentId || settings?.chiefAgentId) === agent.id).length
  if (cards + talks > 0) return { kind: 'running', count: cards + talks }

  const routes = agent.modelConfigs?.length ? agent.modelConfigs : [agent]
  const engines = routes.map(r => harnessState(harnesses.find(h => h.id === r.harness || h.engine === r.harness)))
  if (engines.every(s => BLOCKED_STATES.includes(s))) return { kind: 'fault', engine: engines[0] }

  if ((agent.cooldowns || []).some(c => Number(c.untilMs || 0) > now)) return { kind: 'cooling' }
  return { kind: 'idle' }
}
