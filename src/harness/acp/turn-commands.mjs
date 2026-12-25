// #414 The commands a turn has started, and ending them when the user stops the card.
//
// `session/cancel` ends the turn, not what it started: claude-agent-acp says of its own interrupt that background
// commands survive it, and codex-acp leaves a running `sleep` behind. The stopped agent cannot clean up any more, so the
// adapter does. One ACP process serves many sessions, so the difference between two process lists is not enough: next
// to the turn's commands it holds other cards' commands, their engine processes and MCP servers. A process is ended
// only when all of this holds:
//   • it was not below the engine when the turn began (baseline: PID + start time);
//   • it is, or was when the stop arrived, a descendant of the engine. What the engine lets go of while it cancels
//     belongs to PID 1 afterwards, so the first look comes before session/cancel goes out;
//   • its working directory lies in the card's own worktree. Unknown means no.
// Anything else is logged and left alone. Without a worktree of its own (research, questions, topics) a session shares
// its directory with others: nothing is ended there.
import { realpath } from 'node:fs/promises'
import { sep } from 'node:path'
import { descendantsOf, endProcesses, listProcesses, processKey, stillRunning, workingDirectories } from '../process-tree.mjs'

export const COMMAND_GRACE_MS = 2000 // SIGTERM → SIGKILL
const LOOK_MS = 1000 // the prompt and session/cancel wait for a reading of the process table, but not longer

export function createTurnCommands({ harness, log = console, graceMs = COMMAND_GRACE_MS, cwdOf = workingDirectories }) {
  const running = new Map() // kernel session id -> promise of the clean-up in progress

  const below = client => client.descendants({ timeoutMs: LOOK_MS }).catch(() => null)
  const started = async turn => ((await below(turn.client)) || []).filter(p => !turn.before.has(processKey(p)))

  async function reclaim(turn, { sessionId, worktreePath, seen, stopped }) {
    const early = await seen
    await stopped
    const candidates = new Map([...early, ...await started(turn)].map(p => [processKey(p), p]))
    const left = candidates.size ? stillRunning([...candidates.values()], await listProcesses()) : []
    if (!left.length) return
    const where = { harness, sessionId }
    const root = worktreePath ? await realpath(worktreePath).catch(() => '') : ''
    if (!root) {
      log.info?.('[acp] the stopped turn left processes running; the session has no worktree of its own, so they are kept', { ...where, pids: left.map(p => p.pid) })
      return
    }
    const inWorktree = async processes => {
      const dirs = await cwdOf(processes.map(p => p.pid))
      const mine = processes.filter(({ pid }) => dirs.get(pid) === root || dirs.get(pid)?.startsWith(root + sep))
      const kept = processes.filter(p => !mine.includes(p)).map(({ pid }) => ({ pid, reason: dirs.has(pid) ? 'outside-worktree' : 'cwd-unknown' }))
      if (kept.length) log.info?.('[acp] processes started during the stopped turn were kept', { ...where, kept })
      return mine
    }
    const mine = await inWorktree(left)
    if (!mine.length) return
    turn.ended = true // before the first signal: the engine may react to it at once (adapter cancelOwnTurn)
    const result = await endProcesses(mine, { graceMs, allow: inWorktree })
    log.info?.('[acp] ended the commands of the stopped turn', { ...where, ended: result.ended, killed: result.killed })
    if (result.left.length) log.warn?.('[acp] commands of the stopped turn outlived SIGKILL', { ...where, pids: result.left.map(p => p.pid) })
  }

  return {
    /** The baseline of a turn, taken before its prompt goes out; null (nothing is ended later) when it cannot be read. */
    async baseline(client) {
      const list = await below(client)
      if (!list) log.debug?.('[acp] no process list before the prompt; a stop will not end its commands', { harness })
      return list && { client, before: new Map(list.map(p => [processKey(p), p])) }
    },
    /**
     * The user stops the turn. Resolves after the first look at its processes, when session/cancel may go out; the rest
     * runs on once `stopped` settles and is awaited through pending(). Never rejects.
     */
    async stop(turn, { sessionId, worktreePath = '', stopped }) {
      const seen = started(turn)
      if (!running.has(sessionId)) {
        const task = reclaim(turn, { sessionId, worktreePath, seen, stopped })
          .catch(err => log.warn?.('[acp] could not end the commands of the stopped turn', { harness, sessionId, error: String(err?.message || err) }))
          .finally(() => running.delete(sessionId))
        running.set(sessionId, task)
      }
      await seen
    },
    /** The clean-up in progress for a session, or null. */
    pending: sessionId => running.get(sessionId) || null,
    /**
     * #417 What the turns of a session have left running; null when that cannot be told. Closing the session would end
     * it. `opened` and `prompted` are baselines from before the session was opened and before its first prompt: what came
     * up in between is the session's own engine process with its MCP servers, and what runs below those is its commands.
     * An engine that serves every session from one process (`shared`) starts commands next to those of other sessions.
     * There, and once the session's engine process is no longer the one it was opened with, anything newer counts unless
     * it is known to work outside `cwd`.
     */
    async left({ opened, prompted }, { cwd, shared }) {
      const list = prompted && opened ? await below(prompted.client) : null
      if (!list) return null
      const born = list.filter(p => !prompted.before.has(processKey(p)))
      if (!born.length) return []
      const own = new Map([...prompted.before].filter(([key]) => !opened.before.has(key)))
      const pids = new Set([...own.values()].map(p => p.pid))
      const engines = [...own.values()].filter(p => !pids.has(p.ppid))
      const skip = p => own.has(processKey(p))
      const mine = new Set(stillRunning([...own.values()], list).flatMap(p => descendantsOf(list, p.pid, { skip })))
      if (!shared && engines.length && stillRunning(engines, list).length === engines.length) return [...mine]
      const others = born.filter(p => !mine.has(p))
      const root = await realpath(cwd).catch(() => '')
      const dirs = root ? await cwdOf(others.map(p => p.pid)) : new Map()
      const elsewhere = ({ pid }) => dirs.has(pid) && dirs.get(pid) !== root && !dirs.get(pid).startsWith(root + sep)
      return [...mine, ...others.filter(p => !elsewhere(p))]
    },
  }
}
