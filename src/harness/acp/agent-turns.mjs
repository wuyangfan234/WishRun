// #339 Turns an ACP engine starts by itself, with no session/prompt of ours behind them.
//
// Kimi Code (read from the 2.10.1 bundle and matched against recorded frames) steers a finished background task into
// the running turn by answering our session/prompt with `end_turn` and running the notification as a turn of its own.
// For as long as that turn runs:
//   • its session/update frames keep coming on the same ACP session, after our reply;
//   • every session/prompt is refused before anything starts: -32600 with data.code "turn.agent_busy";
//   • session/cancel does nothing (it only reaches a turn a prompt owns).
// Nothing announces such a turn, but Kimi sends one usage_update whenever a turn ends. The first one after our reply
// belongs to the turn we were answered for; every further one means an agent-started turn has ended. It is not a promise:
// Kimi sends none for a model without a known context size, so every wait also has a bound of its own.
//
// A tool Kimi moved to the background gets no closing tool_call_update once its turn is over: the call simply stays
// open. So a call still open at the reply is a task whose notification, and with it another turn, is still to come.
//
// A manifest opts in with `_meta["infinite-code"].agentTurns` ({} = the defaults below). Without it the adapter never
// enters this file's logic.

export const AGENT_TURN_DEFAULTS = Object.freeze({
  handoffMs: 1000, // after a turn that ended on message text: how long another turn may take to show up
  unfinishedMs: 15000, // the same after a turn that stopped mid-work (longest first token recorded: 9.8 s)
  backgroundMs: 900000, // the same while a task it left in the background has not been notified (a test gate's maximum)
  quietMs: 60000, // silence inside an agent-started turn, no tool open, before it counts as over (end signal missing)
  maxMs: 3600000, // upper bound for everything after the reply
  busyRetryMs: 1000, // first wait after turn.agent_busy; doubles up to 8x
  busyMaxMs: 600000, // give up and report the rejection after this long
})
// Below setTimeout's 2^31-1 ms limit, past which a timer fires at once.
const LIMIT_MAX_MS = 86400000

/** Manifest value → limits, or null when the harness does not opt in. `fail(field, message)` must throw. */
export function agentTurnLimits(value, fail) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object' || Array.isArray(value)) fail('agentTurns', 'must be an object or null')
  for (const [k, v] of Object.entries(value)) {
    if (!Object.hasOwn(AGENT_TURN_DEFAULTS, k)) fail(`agentTurns.${k}`, 'is an unknown field')
    if (!Number.isSafeInteger(v) || v <= 0 || v > LIMIT_MAX_MS) fail(`agentTurns.${k}`, `must be a positive integer (ms) up to ${LIMIT_MAX_MS}`)
  }
  return Object.freeze({ ...AGENT_TURN_DEFAULTS, ...value })
}

const BUSY_REFUSAL_TEXT = /^invalid request: another turn is already in progress\.?$/i

/**
 * May the same prompt be sent again? Only when the engine refused it before starting anything, or work already done
 * would be done twice. That is JSON-RPC "Invalid Request" (-32600) with data.code "turn.agent_busy"; without any
 * data.code, the engine's exact sentence for it. The same words under another code (-32603 turn.failed), beside another
 * data.code or in an error of our own (no numeric code) prove nothing. Rule R27 of the failure classifier matches the
 * words wherever they appear: it only names a failure for the user and never causes a resend.
 */
export function isAgentBusyRejection(err) {
  if (err?.code !== -32600) return false
  const reason = err.data?.code
  return reason === undefined || reason === null ? BUSY_REFUSAL_TEXT.test(String(err.message || '').trim()) : reason === 'turn.agent_busy'
}

/**
 * Does this reply prove that the engine ran `text` as a turn, so that no other turn was running when it began? Kimi
 * answers a slash command, and a prompt cancelled before its turn began, without looking whether a turn is running.
 */
export function isTurnReply(text, reply) {
  return !reply?.error && Boolean(reply?.result?.stopReason) && reply.result.stopReason !== 'cancelled' && !/^\s*\//.test(String(text))
}

const OUTPUT_KINDS = new Set(['agent_message_chunk', 'agent_thought_chunk', 'session_message', 'session_message_chunk'])

/**
 * Follows one session/prompt and whatever the engine runs after answering it. Fed synchronously, in wire order:
 * `observe` with every session/update of the session, `answered` at the reply itself. A reply and the first frames of
 * the next turn often share one stdout chunk, so waiting for the reply's promise would be too late to tell them apart.
 */
export function createAgentTurnWatch(limits, { now = () => performance.now() } = {}) {
  const openTools = new Set() // of the turn that is running
  const background = new Set() // calls a finished turn left open, not yet matched by an agent-started turn
  let repliedAt = null
  let ownReadingDue = false // the answered turn's own usage_update is still to come
  let running = false // an agent-started turn has shown activity, or refused a prompt, and has not ended
  let ended = false // the end signal of an agent-started turn has been read
  let endedOnText = false // the last thing the latest turn produced was message text
  let lastAt = 0
  let updates = 0
  let asleepUntil = null // the deadline settled() is sleeping towards

  function activity() {
    if (repliedAt === null) return
    running = true
    updates++
    lastAt = now()
  }

  /** An agent-started turn is over. It was the notification of one task, the longest-waiting as far as the wire tells. */
  function settleTask() {
    for (const id of background) { background.delete(id); break }
  }

  function turnOver() {
    for (const id of openTools) background.add(id)
    openTools.clear()
    lastAt = now()
  }

  /** Accounts for one frame; true when it ends an agent-started turn. */
  function take(update) {
    const kind = update?.sessionUpdate
    const id = String(update?.toolCallId || '')
    const over = update?.status === 'completed' || update?.status === 'failed'
    if (OUTPUT_KINDS.has(kind)) {
      endedOnText = kind === 'agent_message_chunk'
      activity()
    } else if (kind === 'tool_call') {
      if (!over) openTools.add(id)
      endedOnText = false
      activity()
    } else if (kind === 'tool_call_update') {
      if (openTools.has(id)) {
        if (over) openTools.delete(id)
        activity()
      } else if (over && background.delete(id)) {
        lastAt = now() // a call of an earlier turn has closed: not a turn by itself, but one may follow it now
      }
    } else if (kind === 'usage_update' && repliedAt !== null) {
      if (ownReadingDue) { ownReadingDue = false; return false }
      settleTask()
      running = false
      ended = true
      turnOver()
      return true
    }
    return false
  }

  const cap = () => repliedAt + limits.maxMs
  function due() {
    if (running) return openTools.size ? cap() : Math.min(cap(), lastAt + limits.quietMs)
    if (background.size) return Math.min(cap(), lastAt + limits.backgroundMs)
    return Math.min(cap(), lastAt + (endedOnText ? limits.handoffMs : limits.unfinishedMs))
  }

  function busy() {
    running = true
    lastAt = now()
  }

  return {
    get running() { return running },
    /**
     * Nothing of the engine's own is running or known to be on its way: the last agent-started turn has sent its end
     * signal, or none has begun in the time one has for that. A task still in the background will start another one.
     */
    get over() { return !running && !background.size && (ended || now() >= due()) },
    /** A prompt was refused: a turn is running, whether or not it has shown anything yet. */
    busy,
    /** Frames received after the reply that belong to an agent-started turn. */
    get updates() { return updates },
    get backgroundTasks() { return background.size },
    get elapsedMs() { return repliedAt === null ? 0 : Math.round(now() - repliedAt) },

    /**
     * @returns {'ended'|'sooner'|''} 'ended': this frame ends an agent-started turn. 'sooner': settled() is asleep past
     * the deadline that holds now (the open tool that kept it waiting has closed, a turn has begun while it waited for a
     * background task). Either way whoever sleeps on this watch must be woken to look again.
     */
    observe(update) {
      if (take(update)) return 'ended'
      return asleepUntil !== null && due() < asleepUntil ? 'sooner' : ''
    },

    /** The reply to our session/prompt arrived. A refused prompt ran no turn, so no reading of its own follows. */
    answered({ refused = false } = {}) {
      if (repliedAt !== null) return
      repliedAt = now()
      ownReadingDue = !refused
      turnOver()
      if (refused) busy()
    },

    /**
     * For a watch kept after the user's stop: a later prompt was answered, or given up, and not refused as busy. Its
     * frames were fed to this watch too, because until now nobody could tell whose they were.
     * `blocked`: a turn was running when that prompt was sent, and no reading has ended it. `taken`: isTurnReply.
     * Returns whether a stopped task has yet to report. The prompt itself never settles one: Kimi sends a reading after
     * every turn that ran, cancelled and failed ones included, so the next one counts as the prompt's own.
     */
    passed({ blocked, taken }) {
      if (blocked && !taken) return background.size > 0 // that turn still runs, so the prompt ran nothing
      if (blocked) settleTask() // it made way for the prompt without a reading
      running = false
      ownReadingDue = true
      const left = background.size > 0
      turnOver() // a task the prompt leaves behind reports just like a stopped one, so it has to be waited for as well
      return left
    },

    /**
     * Resolves once no agent-started turn is left to wait for: 'none' (there was none), 'ended', 'max' (still going at
     * maxMs) or 'aborted'. `sleep(ms)` may resolve early; everything is checked again after it. The deadline can also
     * move closer during a sleep: the caller must cut the sleep short when `observe` says so.
     */
    async settled({ sleep, aborted }) {
      try {
        for (;;) {
          if (aborted()) return 'aborted'
          asleepUntil = due()
          const left = asleepUntil - now()
          if (left <= 0) return !updates ? 'none' : running && now() >= cap() ? 'max' : 'ended'
          await sleep(left)
        }
      } finally {
        asleepUntil = null
      }
    },
  }
}

// #362 Kimi's `/compact` only starts the work. The reply (`end_turn`) comes at once, and the outcome follows as message
// text of the session that belongs to no turn (read from the 2.10.1 bundle). The sentences are Kimi's own and fixed.
// "Compaction cancelled." is also what it sends when a compaction has failed. "Compaction is blocked by the current
// turn" is no outcome: the compaction goes on.
const COMPACTION_STARTED = /^Context compaction (?:started|scheduled)\b/
const COMPACTION_OUTCOME = /^(?:Compaction (completed|cancelled)\.|\/compact failed:)/

/** Follows one `/compact`. Feed `observe` every session/update from before the command is sent. */
export function createCompactionWatch() {
  let started = false
  let outcome = null
  return {
    /** Kimi said the compaction is under way and has not said how it ended. */
    get pending() { return started && !outcome },
    /** { ok, text } once Kimi has said how it ended, else null. */
    get outcome() { return outcome },
    /** True when this frame brings the outcome: whoever sleeps on it must be woken. */
    observe(update) {
      if (outcome || update?.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text') return false
      const text = String(update.content.text || '').trim()
      if (COMPACTION_STARTED.test(text)) started = true
      const hit = COMPACTION_OUTCOME.exec(text)
      if (!hit) return false
      outcome = { ok: hit[1] === 'completed', text }
      return true
    },
  }
}
