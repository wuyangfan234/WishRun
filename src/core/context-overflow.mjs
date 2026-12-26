// #415 A session that ran out of context fails again on every continued run. The next start that does not say which
// session to use gets a fresh one (worktree and branch stay), once per streak of overflow failures. The settlement
// ledger records how every build run ended and in which session; the switch is marked on the failure it answers.
export const CONTEXT_OVERFLOW_CODE = 'provider_context_overflow'
export const AUTO_FRESH_KIND = 'build.auto_fresh'
export const CONTEXT_OVERFLOW_REPEAT_REMEDY = '已自动换过一次新会话仍超限，请精简任务书或输入（可拆卡）后再重跑'

const isOverflow = run => run.terminalKind === 'failed' && run.result.stage === 'build' && run.result.errorCode === CONTEXT_OVERFLOW_CODE
// A stopped, replaced or failed-over run neither recovers the card nor fails it for another reason.
const isInconclusive = run => run.terminalKind === 'stopped' || Boolean(run.result.superseded || run.result.failover)

/**
 * Whether the overflow streak that `sessionId` belongs to already had its automatic switch. `runs` = the card's
 * settlements, newest first. A marked switch counts once the card really left the session that overflowed.
 */
export function autoFreshUsed(runs, sessionId) {
  for (const run of runs) {
    if (isInconclusive(run)) continue
    if (!isOverflow(run)) return false
    if (run.result.autoFresh && run.sessionId !== sessionId) return true
  }
  return false
}

/**
 * What a start without an explicit `fresh` does: 'switch' = open a fresh session now, 'pending' = an earlier start
 * decided that but never reached the engine (queued, or failed to launch), '' = keep the usual behaviour.
 * `errorCode` = the classified code of the card's current error.
 */
export function autoFreshDecision({ runs, errorCode, sessionId }) {
  const last = runs[0]
  if (!last || !isOverflow(last)) return ''
  if (last.result.autoFresh) return last.sessionId === sessionId ? 'pending' : ''
  if (errorCode !== CONTEXT_OVERFLOW_CODE) return ''
  return autoFreshUsed(runs, last.sessionId) ? '' : 'switch'
}

/**
 * #431 What the card was told in the session that overflowed and never got done: the instructions of the overflow
 * failures at the head of `runs` (newest first) in one session, oldest first. '' when the last run did not overflow.
 * `instructionsOf(runId)` reads them from the run; `closings` = fixed text a new session gets anyway.
 */
export function overflowedInstructions(runs, { instructionsOf, closings = [] }) {
  const last = runs[0]
  if (!last || !isOverflow(last)) return ''
  const asked = []
  for (const run of runs) {
    if (isInconclusive(run)) continue
    if (!isOverflow(run) || run.sessionId !== last.sessionId) break
    asked.unshift(closings.reduce((text, closing) => text.replaceAll(closing, ''), String(instructionsOf(run.runId) || '')).trim())
  }
  return [...new Set(asked.filter(Boolean))].join('\n\n')
}
