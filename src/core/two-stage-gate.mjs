// #331 Two-stage test gate of repository code cards. Stage 1, before the review, runs the tests the change affects.
// Stage 2, before the merge, runs the project's full testCommand on the exact merge commit about to land (#365: the
// branch merged with the base tip of now, not the branch alone); nothing merges without it. This module holds the rules only: which command stage 1 runs, which commands can be a full run,
// whether a card may merge now (mergeEligibility, the one judgement behind both the merge guard and the delivery
// snapshot), and how far an interrupted merge got. The orchestrator runs the gates and moves the card.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAX_SUMMARY_CHARS, clipChars, runDeterministicTestGate } from './gate-runner.mjs'
import { reviewBindingProblem } from './git-engine.mjs'

const AFFECTED_SCRIPT = 'test:affected'
const SELECT_TIMEOUT_MS = 60 * 1000
const SELECT_STDOUT_BYTES = 4 * 1024 * 1024
const COMMIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/
// The entry exits 2 when it ran nothing (empty selection, bad argument, runner fault); 126/127 never started it.
const NOT_RUN_EXIT_CODES = new Set([2, 126, 127])
// Merge candidates tested for one merge. The queue keeps the kernel's own merges apart, so the base only moves when
// somebody outside pushes to it; a base that never holds still is not a reason to test forever.
export const MAX_MERGE_GATE_RUNS = 3

const short = sha => String(sha || '').slice(0, 8)

export function affectedTestCommand(base) {
  return `npm run --silent ${AFFECTED_SCRIPT} -- --base ${base}`
}

function hasAffectedScript(cwd) {
  try {
    const script = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))?.scripts?.[AFFECTED_SCRIPT]
    return typeof script === 'string' && Boolean(script.trim())
  } catch {
    return false
  }
}

// #367 What an entry may add about its choice: how it chose, how many files of each tier, how many of them are smoke
// tests that run whatever changed. An entry that reports only files is as good, so anything malformed is left out.
function selectionDetails({ strategy, tiers, smoke }) {
  const name = text => typeof text === 'string' && /^[a-z][a-z-]{0,23}$/.test(text)
  const count = n => Number.isInteger(n) && n >= 0
  const known = Object.entries(tiers && typeof tiers === 'object' ? tiers : {})
    .filter(([tier, part]) => name(tier) && count(part?.files) && count(part?.total) && part.files <= part.total)
    .slice(0, 6).map(([tier, { files, total }]) => [tier, { files, total }])
  return {
    ...(name(strategy) ? { strategy } : {}),
    ...(known.length ? { tiers: Object.fromEntries(known) } : {}),
    ...(count(smoke) && smoke > 0 ? { smoke } : {}),
  }
}

/**
 * Ask the project's own affected-test entry what this change needs. Returns null when the project has none,
 * `{ command, files, total, base, strategy?, tiers?, smoke? }` for a usable subset, and `{ reason }` when stage 1 has
 * to run the full command.
 */
export async function selectAffectedTests({ cwd, base, timeoutMs, signal = null, todoId = '', todoNumber = null }) {
  if (!hasAffectedScript(cwd)) return null
  if (!COMMIT_SHA_RE.test(String(base || ''))) return { reason: '无法确定对比基线' }
  const run = await runDeterministicTestGate({
    command: `${affectedTestCommand(base)} --json`,
    cwd,
    timeoutMs: Math.min(SELECT_TIMEOUT_MS, timeoutMs),
    signal,
    todoId,
    todoNumber,
    maxStdoutBytes: SELECT_STDOUT_BYTES,
  })
  if (run.exitCode !== 0) return { reason: `选择命令失败（rc=${run.exitCode}）` }
  let report
  try {
    report = JSON.parse(run.stdout)
  } catch {
    return { reason: '选择结果无法解析' }
  }
  const files = Array.isArray(report?.files) ? report.files.length : 0
  const total = Number(report?.total)
  if (report?.fallback) return { reason: clipChars(report.reason || '选择器要求全量', 160) }
  if (!files) return { reason: '受影响清单为空' }
  if (!Number.isInteger(total) || total < files) return { reason: '选择结果无法解析' }
  if (files === total) return { reason: '受影响范围已是全部测试' }
  return { command: affectedTestCommand(base), files, total, base, ...selectionDetails(report) }
}

export function affectedRunMissing(gate) {
  return !gate.executed || NOT_RUN_EXIT_CODES.has(gate.exitCode)
}

// Commands of a shell line as word lists, quotes and escapes removed. Good enough to find an entry point or a flag.
function shellCommands(text) {
  const commands = [[]]
  let word = null
  let quote = ''
  const add = ch => { word = (word ?? '') + ch }
  const endWord = () => {
    if (word !== null) commands.at(-1).push(word)
    word = null
  }
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\\' && quote !== "'" && i + 1 < text.length) add(text[++i])
    else if (quote && ch !== quote) add(ch)
    else if (quote) quote = ''
    else if (ch === '"' || ch === "'") {
      quote = ch
      add('')
    } else if (ch === '#' && word === null) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1
    } else if (/[;&|()`\n]/.test(ch)) {
      endWord()
      commands.push([])
    } else if (/[\s<>]/.test(ch)) endWord()
    else add(ch)
  }
  endWord()
  return commands
}

// The affected-test entry, as an npm script or as the script file (a backslash path loses its separators above).
const AFFECTED_ENTRY_RE = /^test:affected(?::|$)|test-affected(?:\.[cm]?[jt]s)?$/i
// Flags that make a test entry report or list instead of running anything, with exit code 0.
const PREVIEW_FLAG_RE = /^--(?:json|list|listTests|list-tests|collect-only|help)(?:=|$)/
// The same, but only for the test runner itself: `node --version && npm test` is a full run, `npm test -- --version` is not.
const RUNNER_PREVIEW_FLAG_RE = /^(?:--version|-h)$/

/**
 * Whether a testCommand is known not to be a full test run: the affected-test entry in any form, or a preview that
 * only lists or reports. Exit code 0 of such a command proves nothing about the whole suite, so it never earns
 * `scope: 'full'` and never runs as stage 2. Judged from the command line alone; one such part taints the whole line.
 */
export function isNonFullTestCommand(command) {
  return shellCommands(String(command || '')).some(words => {
    const forwarded = words.indexOf('--')
    return words.some((word, i) => AFFECTED_ENTRY_RE.test(word)
      || PREVIEW_FLAG_RE.test(word)
      || (forwarded >= 0 && i > forwarded && RUNNER_PREVIEW_FLAG_RE.test(word))
      // sh -c "…", cmd /c "…": the quoted text is a command line of its own
      || (i > 0 && /^(?:-[a-z]*c|\/c|eval)$/i.test(words[i - 1]) && isNonFullTestCommand(word)))
  })
}

/** What a run of `command` covers: 'affected' (the kernel's own subset), 'full', or 'partial' (known not to be full). */
export function gateScope(command, selection = null) {
  if (selection?.command) return 'affected'
  return String(command || '').trim() && !isNonFullTestCommand(command) ? 'full' : 'partial'
}

// Write the range of a finished run into its record. `full` has to be earned: a command that can be full, really
// executed, with an exit code. `scope` is absent on records older than #331, which were full.
export function stampGateScope(gate, { command = '', selection = null } = {}) {
  const scope = gateScope(command, selection)
  if (scope !== 'affected') {
    return {
      ...gate,
      scope: scope === 'full' && gate.executed === true && Number.isInteger(gate.exitCode) ? 'full' : 'partial',
      ...(selection?.reason ? { selection: { reason: selection.reason } } : {}),
    }
  }
  const note = ` | affected tests ${selection.files}/${selection.total}, full run before merge`
  const { command: _, ...recorded } = selection
  return {
    ...gate,
    scope,
    selection: recorded,
    summary: clipChars(gate.summary, MAX_SUMMARY_CHARS - note.length) + note,
  }
}

export const isAffectedGate = gate => gate?.scope === 'affected'
const coversAllTests = gate => gate?.scope === undefined || gate.scope === 'full'

export const NON_FULL_COMMAND_MESSAGE = 'testCommand 为选测/预览命令，不能作为全量门禁，拒绝合入；请改回全量测试命令后重试'

// How much a selection ran, for the timeline and the delivery card.
export function selectionScale({ files, total, tiers, smoke }) {
  return `${files}/${total} 个文件${tiers?.render ? `，渲染 ${tiers.render.files}/${tiers.render.total}` : ''}${smoke ? `，含冒烟 ${smoke}` : ''}`
}

// What a reviewer should know about a selection that is not simply everything the change reaches.
const STRATEGY_NOTES = {
  wide: '改动牵连面大，渲染测试只跑了关系最近的一部分',
  'non-render': '改动涉及测试运行器或全局配置，非渲染测试全部跑过，渲染测试只跑了一部分',
}

// One sentence for prompts, cards and wakes. Empty for full, legacy and skipped gates.
export function affectedGateNote(gate) {
  if (gate?.scope === 'partial' && gate.executed) {
    return '门禁执行的是选测或预览命令，不算全量测试；项目改回全量测试命令并补跑通过后，内核才会合入'
  }
  if (!isAffectedGate(gate)) return ''
  const { total, strategy } = gate.selection || {}
  const why = STRATEGY_NOTES[strategy] ? `。${STRATEGY_NOTES[strategy]}` : ''
  return `门禁只跑了受影响的测试${total ? `（${selectionScale(gate.selection)}${why}）` : ''}，合入前内核会对合并后的结果跑全量测试，全量通过才合入`
}

// The project testCommand a record stands for, whichever part of it ran. '' = none configured.
export function testCommandDigest(command) {
  const text = String(command || '').trim()
  return text ? createHash('sha256').update(text).digest('hex').slice(0, 16) : ''
}

// Records older than #331 carry no digest and are taken at their word.
function testCommandChanged(gate, testCommand) {
  return typeof gate?.testCommandDigest === 'string' && gate.testCommandDigest !== testCommandDigest(testCommand)
}

// Emptying the testCommand does not pay the debt of a card that has a record made under one.
function owesFullRun(gate) {
  return Boolean(gate && (gate.testCommandDigest || gate.executed || !coversAllTests(gate)))
}

// #365 Whether a full pass speaks for what would land: the branch merged with the base tip of now. With the merge
// candidate at hand its files decide, so a base that moved without changing them costs no new run. A stored snapshot
// has no candidate and goes by the recorded base tips. '' = it does.
function mergedResultGap({ gate, headSha, baseBranch, baseTip, candidate }) {
  const testedTip = gate?.merge?.baseSha || gate?.baseDrift?.baseTipSha
  const moved = Boolean(testedTip && baseTip && testedTip !== baseTip)
  const missed = gate?.merge || !coversAllTests(gate) ? 0 : Number(gate?.baseDrift?.behind || 0)
  if (candidate && gate?.headSha === headSha) {
    if ((gate.merge?.tree || candidate.headTree) === candidate.tree) return ''
  } else if (!moved && !missed) return ''
  return moved
    ? `基准分支 ${baseBranch} 已从 ${short(testedTip)} 变为 ${short(baseTip)}`
    : `原门禁测的是分支本身，不含基准分支 ${baseBranch} ${missed ? `的 ${missed} 个` : '上的'}新提交`
}

// The gate record against the commit, base tip and testCommand of now. `owed` is settled by a full run before the
// merge, `refused` is not. A failed result refuses only while it still speaks for all three.
function judgeGate({ gate, command, headSha, baseBranch, baseTip, candidate }) {
  const refused = []
  const owed = []
  const owe = (code, message) => owed.push({ code, message, fullRun: true })
  if (command) {
    if (testCommandChanged(gate, command)) owe('test_command_changed', '项目 testCommand 已变更，原门禁记录不再有效')
    if (!gate?.headSha) owe(gate?.executed ? 'gate_unbound' : 'gate_missing', '测试门禁缺少提交 SHA')
    else if (headSha && gate.headSha !== headSha) {
      owe('gate_sha_mismatch', `测试门禁提交 ${short(gate.headSha)} 与当前提交 ${short(headSha)} 不一致`)
    }
    const gap = gate && mergedResultGap({ gate, headSha, baseBranch, baseTip, candidate })
    if (gap) owe('gate_base_moved', gap)
  }
  if (gate?.executed && gate.exitCode !== 0) {
    const failed = { code: 'gate_failed', message: `测试门禁未通过（exitCode=${gate.exitCode}），拒绝合入` }
    if (owed.length) owe(failed.code, failed.message)
    else refused.push(failed)
  }
  if (command) {
    if (isNonFullTestCommand(command)) refused.push({ code: 'test_command_not_full', message: NON_FULL_COMMAND_MESSAGE })
    if (gate && !coversAllTests(gate)) {
      owe('gate_not_full', isAffectedGate(gate) ? '审查前只跑了受影响的测试' : '原门禁记录不是全量测试')
    }
    if (gate?.headSha && gate.executed !== true) owe('gate_missing', '测试门禁未实际执行')
  } else if (owesFullRun(gate)) {
    refused.push({
      code: 'test_command_cleared',
      message: '项目 testCommand 已变更（现为空），原门禁记录不再有效，也无法补跑全量测试门禁，拒绝合入；请恢复 testCommand 后重试',
    })
  }
  return { refused, owed }
}

// A valid review is an APPROVED verdict bound to exactly this clean commit. Without one only the user can merge, and
// only the commit they confirmed.
function judgeReview({ review, reviewSha, headSha, clean, dirtyCount, unreviewedConfirmSha, byUser }) {
  if (headSha === '') return [{ code: 'worktree_unreadable', message: '工作树状态不可读，请检查 worktree' }]
  if (review?.verdict === 'APPROVED' && reviewSha && !review.stale) {
    const binding = { headSha: headSha ?? reviewSha, clean: clean !== false, dirtyCount }
    const message = reviewBindingProblem({ reviewSha }, binding)
    if (!message) return []
    return [...(clean === false ? [{ code: 'worktree_dirty', message }] : []), { code: 'review_outdated', message }]
  }
  const refused = []
  if (!(byUser && unreviewedConfirmSha && unreviewedConfirmSha === headSha)) {
    refused.push({
      code: review?.stale ? 'review_stale' : (reviewSha && headSha && reviewSha !== headSha ? 'review_sha_mismatch' : 'review_missing'),
      message: byUser
        ? '该代码卡尚未通过独立审查（APPROVED），请再次确认后执行未审合入（confirmUnreviewed）'
        : '尚未通过独立审查（APPROVED），按 confirmUnreviewedMerge 安全阀总管不得直接合入；请先 run_review 或调用 ask_user 请用户确认',
      unreviewed: true,
    })
  }
  if (clean === false) refused.push({ code: 'worktree_dirty', message: '工作树存在未提交改动，请提交并重新测试后再合入' })
  return refused
}

/** What a person still has to do before a merge or completion nobody clicked. A user's own click confirms the UI. */
export function judgeHumanGates({ deployPending, uiConfirmPending, autoMergeAfterReview, byUser = false, autoMerged = false }) {
  const refused = []
  const humanGate = { deployHumanGate: Boolean(deployPending), uiHumanGate: Boolean(uiConfirmPending) }
  if (deployPending) refused.push({ code: 'deploy_pending', message: '部署类任务必须由用户放行（部署红线）：总管不得直接合入或关闭', humanGate })
  if (uiConfirmPending && !byUser) {
    refused.push({ code: 'ui_confirm_pending', message: '本卡含 UI 改动，项目要求用户先确认 UI，拒绝合入；请等用户在交付卡上确认', humanGate })
  }
  if (autoMerged && !autoMergeAfterReview) refused.push({ code: 'auto_merge_off', message: '项目已关闭自动合入，请确认后手动合入' })
  return refused
}

/**
 * The one judgement of whether a card may merge, from facts read just now. The merge guard acts on nothing else and
 * the delivery snapshot derives readyToMerge and blockingReasons from it, so the two cannot drift apart.
 *
 *   ok            nothing is missing: this commit goes to Git now
 *   needsFullRun  nothing refuses the merge, but `fullCommand` has to pass on this commit first; then judge again
 *   neither       refused; `reasonCode` and `message` say why, a full run would not help
 *
 * `reasons` lists everything found, the deciding one first. `unreviewed`: allowed by the user's confirmation only.
 * `candidate` is the merge commit that would land (buildMergeCandidate); null where only a prediction is asked for.
 * `headSha` / `clean` are null when nobody read the worktree (a stored snapshot); what depends on them is left out.
 */
export function mergeEligibility({
  gate = null, testCommand = '', headSha = null, clean = null, dirtyCount = 0, baseBranch = 'main', baseTip = '', candidate = null,
  review = null, reviewSha = '', unreviewedConfirmSha = '',
  deployPending = false, uiConfirmPending = false, autoMergeAfterReview = false, caller = 'chief', autoMerged = false,
}) {
  const command = String(testCommand || '').trim()
  const byUser = caller === 'user' && !autoMerged
  const tests = judgeGate({ gate, command, headSha, baseBranch, baseTip, candidate })
  const refused = [
    ...tests.refused,
    ...judgeReview({ review, reviewSha, headSha, clean, dirtyCount, unreviewedConfirmSha, byUser }),
    ...judgeHumanGates({ deployPending, uiConfirmPending, autoMergeAfterReview, byUser, autoMerged }),
  ]
  const reasons = [...refused, ...tests.owed]
  const needsFullRun = !refused.length && tests.owed.length > 0
  return {
    ok: !reasons.length,
    reasonCode: reasons[0]?.code || '',
    message: reasons[0]?.message || '',
    needsFullRun,
    fullCommand: needsFullRun ? command : '',
    unreviewed: !refused.length && !(review?.verdict === 'APPROVED' && reviewSha && !review.stale),
    reasons,
  }
}

// reasonCode → blockingReasons entry of the delivery snapshot. '' = no blocker there: the kernel settles it by itself
// with the full run before the merge. A code that is not listed is reported as it is.
export const SNAPSHOT_BLOCKERS = Object.freeze({
  deploy_pending: 'deploy_redline_pending',
  test_command_not_full: 'test_command_not_full',
  test_command_cleared: 'test_command_cleared',
  test_command_changed: 'test_command_changed',
  gate_failed: 'test_gate_not_passed',
  gate_missing: 'test_gate_not_passed',
  gate_sha_mismatch: 'test_gate_sha_mismatch',
  gate_unbound: '',
  gate_not_full: '',
  gate_base_moved: '',
  worktree_dirty: 'worktree_dirty',
  worktree_unreadable: 'worktree_dirty',
  review_outdated: 'review_stale',
  review_stale: 'review_stale',
  review_sha_mismatch: 'head_sha_mismatch',
  review_missing: 'review_not_approved',
  ui_confirm_pending: 'ui_confirm_pending',
  auto_merge_off: 'auto_merge_off',
})

export function snapshotBlockers(verdict) {
  return [...new Set(verdict.reasons.map(({ code }) => SNAPSHOT_BLOCKERS[code] ?? code).filter(Boolean))]
}

// The stage-1 facts a stage-2 record replaces. retry_merge puts them back, so the full gate runs again. A record that
// names no command takes the digest of the run that replaces it: from then on this card owes that command a pass.
export function preReviewGate(gate, ranDigest = undefined) {
  const kept = gate?.stage === 'merge' ? gate.preReview : gate
  if (!kept) return ranDigest ? { executed: false, testCommandDigest: ranDigest } : null
  const { executed, exitCode, durationMs, summary, headSha, scope, selection, nodeVersion, baseDrift } = kept
  return {
    executed, exitCode, durationMs, summary, headSha, scope, selection, nodeVersion, baseDrift,
    testCommandDigest: kept.testCommandDigest ?? ranDigest,
  }
}

export const failedMergeGate = gate => Boolean(gate?.stage === 'merge' && gate.exitCode !== 0)

// Timeline marks of a merge, newest last: merge.queued (in the merge queue), merge.gate (full gate running, Git
// untouched; both carry the ticket, see mergeTicket), merge.start (Git may have moved), merge.interrupted (a restart hit merge.gate),
// merge.stopped (given up, the Chief or the user takes over) and merge.failed (Git or the full gate refused it, the
// card is in `failed`). They are what a restart has to go by.
export function lastMergeMark(timeline) {
  return (timeline || []).findLast(entry => String(entry?.kind || '').startsWith('merge.')) || null
}

// What a merge.queued or merge.gate mark says about the merge it belongs to, enough to put the card back in the queue
// after a restart as it stood: its place, who asked, and what they passed along.
export function mergeTicket({ headSha, queuedAt, caller = 'chief', autoMerged = false, unreviewed = false, commitMessage = '', acceptanceResults = [] }) {
  if (autoMerged) return { headSha, queuedAt, auto: true }
  return {
    headSha, queuedAt, auto: false, caller,
    ...(unreviewed ? { unreviewed } : {}),
    ...(commitMessage ? { commitMessage } : {}),
    ...(acceptanceResults?.length ? { acceptanceResults } : {}),
  }
}

// #350 The merge that gave up and that nobody has taken over yet: { stage: 'failed' | 'stopped', message, at } or null.
// A later run in `failed` writes its own lastError, so an older failed merge does not speak for it. A cancelled merge
// was somebody's decision.
export function pendingMergeFailure(todo) {
  if (!['failed', 'review'].includes(todo?.phase)) return null
  const mark = (todo.timeline || []).findLast(entry =>
    String(entry?.kind || '').startsWith('merge.') || ['review.start', 'build.start', 'build.rework'].includes(entry?.kind))
  // Older kernels recorded Git and full-gate failures without a kind. Require both the matching merge operation and
  // its exact failure, never infer a merge from arbitrary build error text.
  if (todo.phase === 'failed' && todo.lastError && (mark?.kind === 'merge.start' || mark?.kind === 'merge.gate')) {
    const failure = todo.timeline.findLast(entry => !entry.kind && (mark.kind === 'merge.start'
      ? entry.event === `合入失败：${todo.lastError}`
      : failedMergeGate(todo.testGate) && entry.event?.startsWith('合入前全量测试门禁失败，未合入') && entry.event.endsWith(`：${todo.lastError}`)))
    if (failure && todo.timeline.lastIndexOf(failure) > todo.timeline.lastIndexOf(mark)) {
      return { stage: 'failed', message: todo.lastError, at: Number(failure.at || 0) }
    }
  }
  if (!mark || mark.cancelled || (mark.kind !== 'merge.failed' && mark.kind !== 'merge.stopped')) return null
  const found = stage => ({ stage, message: String(mark.error || mark.event || ''), at: Number(mark.at || 0) })
  if (todo.phase === 'failed') return mark.kind === 'merge.failed' && mark.error === todo.lastError ? found('failed') : null
  return todo.phase === 'review' && mark.kind === 'merge.stopped' ? found('stopped') : null
}
