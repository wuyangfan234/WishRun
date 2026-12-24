// #367 Merge trains. A card at the head of the merge queue that owes a full test run takes the approved cards behind it
// along: their merge commits are chained on top of each other, the project's full testCommand runs once on the last one,
// and a single fast-forward lands them all. What the base branch then points to is the very commit that was tested; the
// merge commits below it are there for the history of each card, the base branch never points to one of them.
//
// Every card (a "car", the first one is the lead) stays under the rules of a merge on its own: before the run and again
// right before landing each is judged by mergeEligibility from facts read just then. Whoever no longer passes gets off,
// and what is left is a different tree, so it is tested again. A card that is refused never boards. It keeps its place
// and hears why when it comes first.
//
// A failed run blames nobody. The train is halved: the front half is tested again, the rest waits in line, and until
// the culprit is found the cards of that train travel in halves too. Alone at last, a card fails by the rules of a
// single merge: one rerun in place, then `gate_failed`. With one bad card among four this takes at most one run more
// than merging them one by one; with none it saves all runs but one.
//
// Nothing of a train is stored. Each card carries its own merge.gate mark with its own ticket, so a restart lines the
// cards up again (startup-recovery.mjs) and a new train forms. INFINITE_CODE_MERGE_TRAIN_MAX=1 turns trains off.
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { MAX_LAST_ERROR_CHARS, clampText } from './diff-budget.mjs'
import { MAX_SUMMARY_CHARS, clipChars } from './gate-runner.mjs'
import {
  MERGE_WORKTREE_PREFIX, checkoutMergeCandidate, compactBaseBranchDrift, describeAutoMerged, discardMergeCandidate,
} from './git-engine.mjs'
import { transitionPhase } from './state-machine.mjs'
import { MAX_MERGE_GATE_RUNS, NON_FULL_COMMAND_MESSAGE, isNonFullTestCommand, mergeTicket, preReviewGate } from './two-stage-gate.mjs'

// Longer trains save little more and fail more often as a whole.
const DEFAULT_MERGE_TRAIN_MAX = 4
const MERGE_TRAIN_CAP = 16

/** Cars per train from a setting or environment value. Anything but a positive integer means the default. */
export function mergeTrainMax(value) {
  const text = String(value ?? '').trim()
  return /^[1-9]\d*$/.test(text) ? Math.min(Number(text), MERGE_TRAIN_CAP) : DEFAULT_MERGE_TRAIN_MAX
}

const cancelled = message => Object.assign(new Error(message), { mergeCancelled: true })
const names = cars => cars.map(({ todo }) => `#${todo.number}`).join('、')
const short = sha => sha.slice(0, 8)
const half = n => Math.max(1, Math.floor(n / 2))

/**
 * `run({ todo, input, claim, repoKey })` merges the locked card at the head of the queue and returns what settleMerged
 * returns for it. The cards it took along are settled through their own queue tickets.
 *
 * readMergeFacts reads everything that has to wait, judgeMergeFacts judges it without waiting, assertMergeable throws
 * what stands against the lead. lockCard / unlockCard hold a card as being merged.
 */
export function createMergeTrain({
  db, clock, emit, log, mergeQueue, maxCars, worktreesRoot, isStopping, isDisposed, lockCard, unlockCard,
  readMergeFacts, judgeMergeFacts, assertMergeable, runTrackedTestGate, ensureWorktreeDeps, clearLiveActivity,
  recordMergeStart, landBranches, settleMerged, settleMergeFailure, wakeManagingTopic,
}) {
  // repoKey -> ids of the cards of a failed train, minus those cleared since. The culprit is among them.
  const suspects = new Map()

  const inMerging = ({ todo }) => db.getTodo(todo.id)?.phase === 'merging'
  const ticketOf = ({ input, claim, pass }) => mergeTicket({ ...input, ...claim, headSha: pass.headSha, unreviewed: pass.verdict.unreviewed })

  function enterGate(car, event) {
    const cur = db.getTodo(car.todo.id)
    db.updateTodo(cur.id, {
      phase: cur.phase === 'merging' ? 'merging' : transitionPhase(cur.phase, 'START_MERGE'),
      timeline: [...(cur.timeline || []), { at: clock(), kind: 'merge.gate', ...ticketOf(car), event }],
    })
  }

  // Git was not touched, so the card goes back to the merge gate it came from, with `mark` as the last word on it.
  function leaveGate(todoId, mark) {
    if (isStopping()) return // the next start finds the merge.gate mark and decides (startup-recovery.mjs)
    const cur = db.getTodo(todoId)
    if (cur?.phase !== 'merging') return
    db.updateTodo(todoId, {
      phase: transitionPhase('merging', 'CANCEL'),
      progress: '',
      timeline: [...(cur.timeline || []), { at: clock(), ...mark }],
    })
  }
  const stopMark = err => ({
    kind: 'merge.stopped', ...(err?.mergeCancelled ? { cancelled: true } : {}), event: `未合入，已退回待处理：${String(err?.message || err)}`,
  })

  // A rider goes back to its place in the line. One that was stopped or sent back meanwhile leaves the line as well.
  function getOff(car, reason) {
    const gone = !isStopping() && !inMerging(car)
    leaveGate(car.todo.id, { kind: 'merge.queued', ...ticketOf(car), event: reason })
    unlockCard(car.todo.id)
    mergeQueue.alight(car.ticket, gone ? { error: cancelled('合入期间任务卡状态已变化，拒绝合入') } : {})
  }

  // Why a rider cannot stay, judged as part of what lands with `tree`. '' = it can.
  function whyOff(car, tree) {
    if (!inMerging(car)) return '合入期间任务卡状态已变化'
    if (car.facts.planError) return String(car.facts.planError.message)
    car.pass = judgeMergeFacts(car.todo, car.input, car.claim, car.facts, tree)
    car.todo = car.pass.todo
    const { verdict, stuck } = car.pass
    return stuck || !(verdict.ok || verdict.needsFullRun) ? verdict.message : ''
  }

  // Read every car anew and judge them together. Riders that cannot go on get off; that changes the merge commits
  // behind them, so the rest is read once more. Returns the cars that stay. What stands against the lead throws.
  async function survey(cars, { gating }) {
    for (;;) {
      let ahead = null
      for (const car of cars) {
        car.facts = await readMergeFacts(car.todo, car.input, { plan: true, previous: car.facts?.candidate, onto: ahead })
        if (!car.facts.candidate) break
        ahead = car.facts.candidate
      }
      // Nothing waits from here on, so what is judged is what is true when the caller goes on.
      const [lead, ...riders] = cars
      if (gating && (isStopping() || !inMerging(lead))) throw cancelled('合入期间任务卡状态已变化，拒绝合入')
      let off = null
      let reason = ''
      for (const car of lead.facts.candidate ? riders : []) {
        reason = whyOff(car, ahead.tree)
        if (reason) { off = car; break }
      }
      if (off) {
        cars = cars.filter(car => car !== off)
        getOff(off, `已离开 #${lead.todo.number} 的合入列车，回到合入队列：${reason}`)
        continue
      }
      lead.pass = await assertMergeable(judgeMergeFacts(lead.todo, lead.input, lead.claim, lead.facts, ahead?.tree), lead.input, { gating })
      lead.todo = lead.pass.todo
      return cars
    }
  }

  // How many cars this train may have and which cards fit in. Suspects travel among themselves, in halves.
  function seats(repoKey, lead) {
    const blamed = suspects.get(repoKey) || new Set()
    const left = [lead.todo.id, ...mergeQueue.waiting(repoKey).map(({ todoId }) => todoId)].filter(id => blamed.has(id))
    if (!left.length) suspects.delete(repoKey)
    return blamed.has(lead.todo.id)
      ? { limit: half(left.length), fits: id => blamed.has(id) }
      : { limit: maxCars, fits: id => !blamed.has(id) }
  }

  async function hopOn(ticket, lead, ahead) {
    const { input, claim } = ticket.merge
    const seen = db.getTodo(ticket.todoId)
    // Only from `review`: that is where a card returns to when it gets off.
    if (seen?.phase !== 'review' || seen.projectId !== lead.todo.projectId) return null
    const facts = await readMergeFacts(seen, input, { plan: true, onto: ahead.facts.candidate })
    if (!facts.candidate || facts.baseBranch !== lead.facts.baseBranch || facts.candidate.sha === ahead.facts.candidate.sha) return null
    await lockCard(input)
    let aboard = false
    try {
      // From here on nothing waits. The card may have left the line or been sent back while it was read.
      const waiting = mergeQueue.find(ticket.todoId)
      if (waiting?.ticket !== ticket || waiting.running || !ticket.wanted() || db.getTodo(seen.id)?.phase !== 'review') return null
      const pass = judgeMergeFacts(seen, input, claim, facts)
      if (pass.stuck || !(pass.verdict.ok || pass.verdict.needsFullRun)) return null
      const car = { todo: pass.todo, input, claim, ticket, facts, pass }
      enterGate(car, `已并入 #${lead.todo.number} 的合入列车，合并后一起跑一次全量测试门禁`)
      mergeQueue.board(ticket)
      aboard = true
      return car
    } finally {
      if (!aboard) unlockCard(seen.id)
    }
  }

  async function board(repoKey, cars) {
    // Cards asked for in the same breath, as after a restart, are still being judged on their way into the line.
    await mergeQueue.arrivals(repoKey)
    const { limit, fits } = seats(repoKey, cars[0])
    for (const ticket of mergeQueue.waiting(repoKey)) {
      if (cars.length >= limit || isStopping() || !inMerging(cars[0])) return
      if (!fits(ticket.todoId)) continue
      const car = await hopOn(ticket, cars[0], cars.at(-1)).catch(err => {
        log?.warn?.('[core] card did not board the merge train', { todoId: ticket.todoId, error: String(err?.message || err) })
        return null
      })
      if (car) cars.push(car)
    }
  }

  // #331 stage 2, #365: the full testCommand on the merge commit about to land, with the cards in `merging`. A card on
  // its own runs in its worktree when the merge has the same files, everything else in a disposable worktree.
  // `outcome`: 'passed', recorded on every car; 'split', `cars` is the half to go on with; 'left', a rider was stopped
  // and the result is worth nothing; 'failed', the first failure of a card on its own, which keeps its place and is run
  // once more. The second settles the card like a failed build gate and wakes the Chief. Every other way out throws.
  async function test(repoKey, cars, { command, gap, failure }) {
    if (!command || isNonFullTestCommand(command)) throw new Error(NON_FULL_COMMAND_MESSAGE)
    const [lead] = cars
    const solo = cars.length === 1
    const { project, headSha, drift } = lead.pass
    const { sha, tree, baseSha, headTree } = cars.at(-1).facts.candidate
    const ownFiles = solo && tree === headTree
    const what = ownFiles ? short(headSha) : `${solo ? short(headSha) : names(cars)} 与 ${short(baseSha)} 的合并结果 ${short(sha)}`
    enterGate(lead, `${gap}，合入前对 ${what} ${failure ? '原地重跑' : '运行'}全量测试门禁`)
    mergeQueue.note(lead.todo.id, `正在对 ${what} ${failure ? '重跑' : '跑'}全量测试，通过后合入`)
    for (const { todo } of cars.slice(1)) mergeQueue.note(todo.id, `与 #${lead.todo.number} 同一趟合入列车，正在跑全量测试，通过后一起合入`)
    const depsFrom = ownFiles ? [] : cars.map(({ todo }) => todo.worktreePath)
    const cwd = ownFiles ? lead.todo.worktreePath : join(worktreesRoot, `${MERGE_WORKTREE_PREFIX}${lead.todo.id}`)
    const place = { repoPath: project.repoPath, worktreePath: cwd, depsFrom, allowedRoot: worktreesRoot }
    let result
    try {
      if (ownFiles) ensureWorktreeDeps(lead.todo, project)
      else await checkoutMergeCandidate({ ...place, sha })
      // A card may have been stopped while Git was writing the files.
      result = isStopping() || !cars.every(inMerging) ? { cancelled: true } : await runTrackedTestGate({
        todoId: lead.todo.id, todoNumber: lead.todo.number, command, cwd, project, bindGitHead: true, baseDrift: drift, depsFrom,
        riders: cars.slice(1).map(({ todo }) => todo.id),
      })
    } finally {
      if (!isDisposed()) clearLiveActivity(lead.todo.id)
      if (!ownFiles) await discardMergeCandidate(place).catch(err => log?.warn?.('[core] merge worktree not removed', { todoId: lead.todo.id, error: String(err?.message || err) }))
    }
    const riderLeft = inMerging(lead) && !cars.every(inMerging)
    if (isStopping() || (result.cancelled && !riderLeft)) throw cancelled('测试门禁已中止，拒绝合入')
    if (!inMerging(lead)) throw cancelled('合入期间任务卡状态已变化，拒绝合入')
    if (riderLeft) return { outcome: 'left', cars }
    if (result.gate.headSha !== (ownFiles ? headSha : sha)) throw new Error('工作树 HEAD 在合入前发生变化，请重新审查后再合入')

    const passed = result.gate.executed && result.gate.exitCode === 0
    // The record is about the card's commit, like every gate record; `merge` says what it was tested as.
    const recordFor = car => {
      const { baseDrift, ...gate } = result.gate
      const ownDrift = car === lead ? baseDrift : compactBaseBranchDrift(car.facts.drift)
      return {
        ...gate, headSha: car.facts.headSha, stage: 'merge',
        merge: {
          sha, tree, baseSha,
          ...(solo ? {} : { train: cars.map(({ todo, facts }) => ({ todoId: todo.id, number: todo.number, headSha: facts.headSha, sha: facts.candidate.sha })) }),
        },
        ...(ownDrift ? { baseDrift: ownDrift } : {}),
        preReview: preReviewGate(db.getTodo(car.todo.id).testGate, gate.testCommandDigest),
      }
    }
    const noteAll = (list, event) => list.forEach(car => { car.todo = db.appendTodoTimeline(car.todo.id, event) })

    if (!solo && passed) {
      const shared = ` | 合入列车 ${names(cars)} 共用本次全量`
      for (const car of cars) {
        const gate = recordFor(car)
        gate.summary = clipChars(gate.summary, MAX_SUMMARY_CHARS - shared.length) + shared
        car.todo = db.updateTodo(car.todo.id, {
          testGate: gate,
          timeline: [...db.getTodo(car.todo.id).timeline, { at: clock(), event: `合入前全量测试门禁通过（${what}）：${gate.summary}` }],
        })
      }
      return { outcome: 'passed', cars }
    }
    if (!solo) {
      // Not on the record of any card: nobody knows yet whose failure it is.
      suspects.set(repoKey, new Set(cars.map(({ todo }) => todo.id)))
      const kept = cars.slice(0, half(cars.length))
      const event = `合入列车（${what}）的全量测试门禁未通过，拆成两半分别重测，尚不能断定是哪张卡：${result.gate.summary}`
      noteAll(kept, event)
      for (const car of cars.slice(kept.length)) getOff(car, `${event}。本卡回到合入队列`)
      return { outcome: 'split', cars: kept }
    }

    const gate = recordFor(lead)
    if (!passed && gate.executed && !failure) {
      noteAll(cars, `合入前全量测试门禁首次未通过（${what}），保留队位并原地重跑 1 次：${gate.summary}`)
      return { outcome: 'failed', cars, failure: gate }
    }
    if (failure) {
      const first = clipChars(failure.summary, MAX_SUMMARY_CHARS / 2 - 40)
      // The rerun replaces the record, and with it the only copy of why the first run failed.
      gate.firstFailure = { exitCode: failure.exitCode, summary: first, ...(failure.outputTail ? { outputTail: failure.outputTail } : {}) }
      gate.summary = passed
        ? `${clipChars(gate.summary, MAX_SUMMARY_CHARS / 2)} | 首次未通过，原地重跑后通过。首次：${first}`
        : `${clipChars(gate.summary, MAX_SUMMARY_CHARS / 2)} | 已原地重跑 1 次仍未通过。首次：${first}`
    }
    const latest = db.getTodo(lead.todo.id)
    if (passed) {
      lead.todo = db.updateTodo(latest.id, {
        testGate: gate,
        timeline: [...latest.timeline, { at: clock(), event: `合入前全量测试门禁通过（${what}）：${gate.summary}` }],
      })
      return { outcome: 'passed', cars }
    }
    suspects.delete(repoKey) // found
    const failed = db.updateTodo(latest.id, {
      phase: transitionPhase('merging', 'BUILD_FAILED'),
      progress: '',
      testGate: gate,
      lastError: gate.summary,
      failedCount: Number(latest.failedCount || 0) + 1,
      timeline: [...latest.timeline, {
        at: clock(), kind: 'merge.failed', error: clampText(gate.summary, MAX_LAST_ERROR_CHARS),
        event: `合入前全量测试门禁失败，未合入（${what}）：${gate.summary}`,
      }],
    })
    const driftNote = result.baseDrift ? { baseDrift: result.baseDrift } : {}
    emit('core.todo.gate.failed', { todo: failed, testGate: gate, ...driftNote })
    await wakeManagingTopic(failed, 'gate_failed', gate.summary, driftNote)
    throw new Error(gate.executed ? `测试门禁未通过（exitCode=${gate.exitCode}），拒绝合入` : '尚未通过确定性测试门禁，拒绝合入')
  }

  function startMerge({ todo, claim, pass, facts: { baseBranch, drift, candidate } }) {
    recordMergeStart({
      todo, baseBranch, preMergeDrift: drift,
      notes: [pass.verdict.unreviewed ? claim.confirmNote : '', describeAutoMerged(candidate?.autoMerged, baseBranch)],
    })
  }

  // The base branch has moved. Settling is bookkeeping, one card's trouble with it does not touch the others.
  async function settleAll(cars, merged) {
    const settled = []
    for (const [i, car] of cars.entries()) {
      settled.push(await settleMerged(car, merged[i]).then(value => ({ value }), error => ({ error })))
      if (!car.ticket) continue
      const { value, error } = settled[i]
      if (error) leaveGate(car.todo.id, stopMark(error))
      unlockCard(car.todo.id)
      mergeQueue.alight(car.ticket, value ? { landed: value } : { error })
    }
    if (settled[0].error) throw settled[0].error
    return settled[0].value
  }

  async function run({ repoKey, ...lead }) {
    const opId = randomBytes(6).toString('hex')
    let cars = [lead]
    let gating = false // in `merging`, Git untouched
    let landing = false // whatever goes wrong now is a failed merge
    let alone = false
    let boarded = false
    let failure = null
    let passes = 0 // passed runs of which nothing has landed
    let moves = 0 // base branch moved between the check and the fast-forward
    try {
      // #365 Test the merge commit, then land that very commit. A base branch somebody else moved gets a new merge
      // commit, tested again unless its files are the same.
      for (;;) {
        cars = await survey(cars, { gating })
        if (lead.facts.planError) {
          startMerge(lead)
          landing = true
          throw lead.facts.planError
        }
        const owing = cars.find(({ pass }) => !pass.verdict.ok)?.pass.verdict
        if (!owing) {
          cars.forEach(startMerge)
          let merged
          try {
            merged = await landBranches({
              project: lead.pass.project, baseBranch: lead.facts.baseBranch,
              cars: cars.map(({ todo, facts, claim }) => ({ todo, candidate: facts.candidate, confirmedHeadSha: claim.confirmSha })),
            })
          } catch (err) {
            gating = true // refused by Git before anything moved
            if (err.outcome === 'base_moved') {
              moves += 1
              if (Math.max(moves, passes) < MAX_MERGE_GATE_RUNS) continue
              throw err
            }
            landing = cars.length === 1
            if (landing) throw err
            // One of them stands in the way. The lead goes on alone, the others come first in their turn.
            for (const car of cars.slice(1)) getOff(car, `#${lead.todo.number} 的合入列车未能落仓，回到合入队列：${String(err.message)}`)
            cars = [lead]
            alone = true
            continue
          }
          // Git already succeeded. Subsequent bookkeeping is never a merge failure.
          for (const { todo } of cars) suspects.get(repoKey)?.delete(todo.id)
          const landed = cars
          cars = [lead]
          return await settleAll(landed, merged)
        }
        if (passes >= MAX_MERGE_GATE_RUNS) {
          throw new Error(`${owing.message}，已连续重跑 ${passes} 次全量测试门禁，请等基准分支稳定后再合入`)
        }
        lead.input.onHold?.()
        if (!boarded && !alone && !failure && maxCars > 1 && mergeQueue.hasOthers(repoKey)) {
          // In `merging` first, so that stopping the lead is noticed while the others board.
          enterGate(lead, `${owing.message}，合入前要跑全量测试门禁，先看队列里哪些卡可以一起测`)
          gating = true
          boarded = true
          await board(repoKey, cars)
          continue
        }
        boarded = false
        gating = true
        const tested = await test(repoKey, cars, { command: owing.fullCommand, gap: owing.message, failure })
        cars = tested.cars
        failure = tested.failure || failure
        if (tested.outcome === 'passed') passes += 1
      }
    } catch (err) {
      if (landing) {
        const { baseBranch, drift } = lead.facts
        const { settledFail, errMsg } = settleMergeFailure({ err, todo: lead.todo, mergeOpId: opId, baseBranch, preMergeDrift: drift, caller: lead.input.caller || 'chief' })
        if (settledFail?.applied && settledFail.todo) {
          await wakeManagingTopic(settledFail.todo, 'merge_failed', errMsg, { baseDrift: drift })
        }
      } else if (gating) leaveGate(lead.todo.id, stopMark(err))
      throw err
    } finally {
      for (const car of cars.slice(1)) getOff(car, `#${lead.todo.number} 未合入，合入列车解散，回到合入队列`)
    }
  }

  return { run }
}
