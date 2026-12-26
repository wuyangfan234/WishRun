// #429 The kernel waits for something outside of it, and wakes a topic once when it is settled. No session is kept
// busy meanwhile and no Agent polls. The only condition so far: the GitHub CI of one full commit SHA.
//
// What a tool like this has to rule out (it happened elsewhere): 1105 waits piling up in one workspace, one wait
// registered 97 times in 13 hours, 3533 wakes pushing aside what the user had asked for since. Hence:
//   - a wait leaves `armed` once and for good. Nothing here ever creates or renews one, only the tool call does;
//   - per topic one armed wait per dedupe key (unique index), and a cap per topic, in total and per commit and day;
//   - every wait has a deadline;
//   - a wake that was certainly not delivered is tried 3 times. One whose fate is unknown is left to the wake ledger
//     (entry-loops.mjs), which has a limit of its own.
// The wake states facts. It never pushes, merges or deploys.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { clampText } from './diff-budget.mjs'
import { detectGithubRemote, parseGithubRepoInput } from './git-engine.mjs'
import { GH_LOGIN_COMMAND, GH_TIMEOUT_MS, redactSecrets, resolveGhBin } from './github-cli.mjs'
import { formatShanghaiMinute, parseRunAtToMs } from './schedule-engine.mjs'

const SECOND_MS = 1000
const MINUTE_MS = 60 * SECOND_MS
const HOUR_MS = 60 * MINUTE_MS

export const EXTERNAL_WAIT_KINDS = Object.freeze(['github_ci'])
export const EXTERNAL_WAIT_ACTIONS = Object.freeze(['arm', 'cancel', 'list'])
export const EXTERNAL_WAIT_LIMITS = Object.freeze({
  armedPerTopic: 20,
  armedTotal: 200,
  armsPerCommit: 12, // by one topic for one commit within armsWindowMs, whatever became of them
  armsWindowMs: 24 * HOUR_MS,
  defaultTimeoutMinutes: 60,
  maxTimeoutMinutes: 24 * 60,
  noteChars: 200,
  dedupeKeyChars: 200,
  hardErrors: 5, // in a row
  retryBackoffMaxMs: 15 * MINUTE_MS,
  checksPerTick: 10, // different commits
  restartSpreadMs: 30 * SECOND_MS,
  lastCheckLeadMs: 30 * SECOND_MS,
  expiredNoticeMs: HOUR_MS,
  wakeAttempts: 3,
  wakeRetryMs: Object.freeze([MINUTE_MS, 5 * MINUTE_MS]),
  quotaRecheckMs: 5 * MINUTE_MS,
  quotaHoldMs: 24 * HOUR_MS,
  itemsListed: 10,
  keepEndedMs: 30 * 24 * HOUR_MS,
})
const L = EXTERNAL_WAIT_LIMITS
const TRIGGER = 'external_wait'

// ---- State machine and timing (no I/O) ----

const END_STATES = Object.freeze(['matched', 'failed', 'expired', 'cancelled'])

export const canTransition = (from, to) => from === 'armed' && END_STATES.includes(to)

/** null before the deadline. Long after it (the kernel was down) the topic is not told: that would only interrupt. */
export function expireWait({ deadlineAt }, now) {
  if (now < deadlineAt) return null
  return { state: 'expired', reason: 'deadline', wakeState: now - deadlineAt > L.expiredNoticeMs ? 'skipped' : 'pending' }
}

/** Checks thin out with the time already waited: most CI runs take minutes, and the GitHub API is rate-limited. */
export function checkIntervalMs(elapsedMs) {
  if (elapsedMs < MINUTE_MS) return 30 * SECOND_MS
  if (elapsedMs < 5 * MINUTE_MS) return 60 * SECOND_MS
  if (elapsedMs < 15 * MINUTE_MS) return 120 * SECOND_MS
  return 300 * SECOND_MS
}

/** After the nth throttled or unreachable answer in a row. */
export const retryBackoffMs = streak => Math.min(L.retryBackoffMaxMs, MINUTE_MS * 2 ** Math.min(Math.max(streak, 1) - 1, 10))

/** Up to a fifth early, so waits registered together drift apart. One check falls shortly before the deadline. */
export function nextCheckAt(wait, now, { random = Math.random, retryStreak = 0 } = {}) {
  const interval = Math.max(checkIntervalMs(now - wait.createdAt), retryStreak ? retryBackoffMs(retryStreak) : 0)
  const at = now + Math.round(interval * (1 - 0.2 * random()))
  const lastCheck = wait.deadlineAt - L.lastCheckLeadMs
  return now < lastCheck ? Math.min(at, lastCheck) : wait.deadlineAt
}

/**
 * fatal: asking again will not help (no such repository or commit, no valid login, gh missing).
 * rate_limited: GitHub throttles this account. A 403 counts as such, GitHub uses it for both.
 * retry: everything else, such as 5xx, a timeout or no network.
 */
export function classifyGithubError({ status = 0, message = '', missingGh = false } = {}) {
  if (missingGh) return 'fatal'
  if (status === 403 || status === 429 || /rate limit/i.test(message)) return 'rate_limited'
  if (status >= 400 && status < 500 && status !== 408) return 'fatal'
  if (!status && /gh auth login/i.test(message)) return 'fatal'
  return 'retry'
}

// ---- What the checks of a commit amount to ----

const RUN_ID_RE = /\/actions\/runs\/(\d+)(?:\/|$)/
const runIdOf = check => RUN_ID_RE.exec(String(check.url || ''))?.[1] || ''

/** `skipped` is neither: it does not hold up a pass, and it is none (a skipped gate does not count here either). */
export function ciBucket({ status, conclusion }) {
  if (status !== 'completed') return 'pending'
  if (conclusion === 'success' || conclusion === 'neutral') return 'passed'
  return conclusion === 'skipped' ? 'skipped' : 'failed'
}

function latestBy(items, keyOf) {
  const out = new Map()
  for (const item of items) {
    const key = keyOf(item)
    if (!out.has(key) || Number(item.id) > Number(out.get(key).id)) out.set(key, item)
  }
  return [...out.values()]
}

const oneLine = (text, max) => clampText(String(text ?? '').replace(/[\s\p{Cc}]+/gu, ' ').trim(), max)
const linkOf = url => (/^https:\/\/\S{1,300}$/.test(String(url || '')) ? String(url) : '')

/**
 * passed / failed once every check of exactly this commit is over, pending before. No check at all, or only skipped
 * ones, stays pending: CI may not have been created yet.
 *
 * The check runs alone would pass too early. A job that `needs` another one has no check run until that one is done,
 * so between the two everything listed is green. Its workflow run is what still says in_progress.
 * A commit pushed or dispatched again has older runs of the same workflow. As on GitHub the latest one counts.
 */
export function summarizeCi({ checks = [], runs = [] }, sha) {
  const ofCommit = item => String(item?.head_sha || '').toLowerCase() === String(sha).toLowerCase()
  const allRuns = runs.filter(ofCommit)
  const liveRuns = latestBy(allRuns, run => `${run.workflow}:${run.event}`)
  const live = new Set(liveRuns.map(run => String(run.id)))
  const known = new Set(allRuns.map(run => String(run.id)))
  const allChecks = checks.filter(ofCommit)
  const jobs = allChecks.filter(check => live.has(runIdOf(check)))
  const others = latestBy(allChecks.filter(check => !known.has(runIdOf(check))), check => `${check.app}:${check.name}`)
  // A workflow run is listed itself only when none of its jobs says the same.
  const own = liveRuns
    .filter(run => !jobs.some(check => runIdOf(check) === String(run.id) && ciBucket(check) === ciBucket(run)))
    .map(run => ({ ...run, name: `工作流 ${run.name}` }))
  const items = [...jobs, ...others, ...own]
  const inBucket = bucket => items.filter(item => ciBucket(item) === bucket)
  const pending = inBucket('pending')
  const failed = inBucket('failed')
  const passed = inBucket('passed').length
  return {
    outcome: pending.length ? 'pending' : failed.length ? 'failed' : passed ? 'passed' : 'pending',
    total: items.length,
    passed,
    skipped: inBucket('skipped').length,
    pendingCount: pending.length,
    pending: pending.slice(0, L.itemsListed).map(item => oneLine(item.name, 80)),
    failedCount: failed.length,
    failed: failed.slice(0, L.itemsListed).map(item => ({
      name: oneLine(item.name, 80), conclusion: oneLine(item.conclusion || 'unknown', 30), url: linkOf(item.url),
    })),
    supersededFailures: allRuns.filter(run => !live.has(String(run.id)) && ciBucket(run) === 'failed').length,
  }
}

const ENDS = Object.freeze({ passed: ['matched', 'ci_passed'], failed: ['failed', 'ci_failed'] })

/** What one answer from GitHub makes of an armed wait. `result` is { ci } or { error: { category, message } }. */
export function advanceWait(wait, result, { now, random = Math.random }) {
  const { error } = result
  const fatal = error?.category === 'fatal'
  // Only an answer ends a row of errors. A throttled call says nothing about the ones before it.
  const errorStreak = error ? wait.errorStreak + (fatal ? 1 : 0) : 0
  const retryStreak = error ? wait.retryStreak + (fatal ? 0 : 1) : 0
  const summary = error ? null : summarizeCi(result.ci, wait.params.sha)
  const [state, reason] = (fatal && errorStreak >= L.hardErrors ? ['failed', 'query_failed'] : ENDS[summary?.outcome]) || ['armed', '']
  return {
    state,
    reason,
    errorStreak,
    retryStreak,
    detail: error ? { ...wait.detail, error: error.message } : { ...summary, checkedAt: now },
    nextCheckAt: nextCheckAt(wait, now, { random, retryStreak: error && !fatal ? retryStreak : 0 }),
  }
}

// ---- The words of the wake: facts only ----

const more = (count, listed) => (count > listed ? ` 等 ${count} 项` : '')

export function buildWakeText(wait, { cardNumber = 0 } = {}) {
  const { params: { repo, sha }, detail, note } = wait
  const target = `仓库 ${repo} 提交 ${sha} 的 GitHub CI`
  const took = `用时 ${Math.max(1, Math.round((wait.resolvedAt - wait.createdAt) / MINUTE_MS))} 分钟。`
  const failures = (detail.failed || []).map(f => `- ${f.name}（${f.conclusion}）${f.url ? ` ${f.url}` : ''}`)
  if (detail.failedCount > failures.length) failures.push(`- 另有 ${detail.failedCount - failures.length} 项未列出`)
  const older = detail.supersededFailures ? `同一工作流较早的 ${detail.supersededFailures} 次失败运行已被新运行取代，未计入。` : ''
  const lines = []
  if (wait.reason === 'ci_passed') {
    lines.push(`[外部等待完成] ${target} 全部通过（${detail.passed} 项检查${detail.skipped ? `，另有 ${detail.skipped} 项跳过` : ''}）。${older}${took}`)
  } else if (wait.reason === 'ci_failed') {
    lines.push(`[外部等待完成] ${target} 未通过：${detail.total} 项检查中 ${detail.failedCount} 项没有成功。${older}${took}`, ...failures)
  } else if (wait.reason === 'query_failed') {
    lines.push(`[外部等待失败] 查询${target} 连续 ${L.hardErrors} 次出错，已停止等待，CI 结论未知。${took}`, `最后一次错误：${detail.error}`)
  } else {
    lines.push(`[外部等待超时] ${target} 到截止时间 ${formatShanghaiMinute(wait.deadlineAt)}（北京时间）仍没有最终结论。${took}`)
    if (!detail.checkedAt) lines.push('等待期间没有一次成功读到检查结果。')
    else {
      lines.push(`最后一次读到检查结果：${formatShanghaiMinute(detail.checkedAt)}（北京时间）。`)
      if (detail.pendingCount) lines.push(`仍未结束：${detail.pending.join('、')}${more(detail.pendingCount, detail.pending.length)}`)
      else lines.push(detail.total ? `${detail.total} 项检查全部是跳过，没有一项实际运行。` : '该提交没有任何检查记录。')
      if (failures.length) lines.push('已经失败：', ...failures)
    }
    if (detail.error) lines.push(`最近一次查询错误：${detail.error}`)
  }
  if (wait.reason !== 'query_failed') lines.push(`检查页：https://github.com/${repo}/commit/${sha}/checks`)
  if (cardNumber) lines.push(`关联任务卡：#${cardNumber}`)
  if (note) lines.push(`备注：${note}`)
  return lines.join('\n')
}

// ---- Reading GitHub through the local gh login ----

const CHECKS_JQ = '.check_runs[] | {id, name, app: .app.slug, status, conclusion, head_sha, url: .html_url} | tojson'
const RUNS_JQ = '.workflow_runs[] | {id, name, workflow: .workflow_id, event, status, conclusion, head_sha, url: .html_url} | tojson'

function ghError(message, extra = {}) {
  const text = oneLine(redactSecrets(message), 200)
  return Object.assign(new Error(text), { category: classifyGithubError({ message: text, ...extra }) })
}

/** ({ repo, sha }) → { checks, runs }. Never sees the token: gh signs the requests itself. */
export function createGithubCiReader({ env = process.env, timeoutMs = GH_TIMEOUT_MS, signal } = {}) {
  const get = (bin, path, jq) => new Promise((resolve, reject) => {
    execFile(bin, ['api', '--method', 'GET', '--paginate', path, '--jq', jq], {
      timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, signal, env: { ...env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
    }, (err, stdout, stderr) => {
      if (err) {
        const text = String(stderr || '').trim()
        const status = Number(/\(HTTP (\d{3})\)/.exec(text)?.[1] || 0)
        reject(ghError(err.killed ? `gh 在 ${timeoutMs / 1000} 秒内没有返回` : text.split('\n')[0] || 'gh api 执行失败', { status }))
        return
      }
      try {
        resolve(stdout.split('\n').filter(Boolean).map(line => JSON.parse(line)))
      } catch {
        reject(ghError('gh api 返回的不是 JSON'))
      }
    })
  })
  return async ({ repo, sha }) => {
    const bin = resolveGhBin(env)
    if (!bin) throw ghError(`未找到 gh 命令，安装 GitHub CLI 后运行 ${GH_LOGIN_COMMAND}`, { missingGh: true })
    const [checks, runs] = await Promise.all([
      get(bin, `repos/${repo}/commits/${sha}/check-runs?per_page=100`, CHECKS_JQ),
      get(bin, `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`, RUNS_JQ),
    ])
    return { checks, runs }
  }
}

// ---- Arguments ----

const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/
const SHA_RE = /^[0-9a-f]{40}$/i
const TIME_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i

function textArg(args, name, max) {
  const value = args[name]
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error(`${name} 必须是字符串`)
  const text = value.trim()
  if (text.length > max) throw new Error(`${name} 最多 ${max} 字，收到 ${text.length} 字`)
  return text
}

/** Always an absolute time: `deadline`, or `timeoutMinutes` from now (default 60), 24 hours ahead at the most. */
function deadlineArg(args, now) {
  const given = textArg(args, 'deadline', 40)
  const minutes = args.timeoutMinutes ?? null
  if (given && minutes !== null) throw new Error('deadline 与 timeoutMinutes 只能传一个')
  if (!given) {
    const value = minutes ?? L.defaultTimeoutMinutes
    if (!Number.isInteger(value) || value < 1 || value > L.maxTimeoutMinutes) {
      throw new Error(`timeoutMinutes 必须是 1 至 ${L.maxTimeoutMinutes} 的整数`)
    }
    return now + value * MINUTE_MS
  }
  const at = TIME_RE.test(given) ? parseRunAtToMs(given, 'Asia/Shanghai') : 0
  if (!at) throw new Error('deadline 必须是 ISO 时间，例如 2026-01-31T18:00（不带时区时按北京时间）')
  if (at <= now) throw new Error('deadline 必须晚于现在')
  if (at > now + L.maxTimeoutMinutes * MINUTE_MS) throw new Error(`deadline 最远只能到 ${L.maxTimeoutMinutes / 60} 小时后`)
  return at
}

// ---- The service: rows, checks, wakes ----

const parseJson = text => { try { return JSON.parse(text) || {} } catch { return {} } }

const mapWait = row => row && ({
  id: row.id, topicId: row.topic_id, todoId: row.todo_id, kind: row.kind, params: parseJson(row.params_json),
  dedupeKey: row.dedupe_key, note: row.note, state: row.state, reason: row.reason,
  errorStreak: row.error_streak, retryStreak: row.retry_streak, nextCheckAt: row.next_check_at, deadlineAt: row.deadline_at,
  detail: parseJson(row.last_detail_json),
  wakeState: row.wake_state, wakeAttempts: row.wake_attempts, wakeStartedAt: row.wake_started_at, wakeId: row.wake_id,
  createdAt: row.created_at, updatedAt: row.updated_at, resolvedAt: row.resolved_at,
})

const groupKey = ({ params: { repo, sha } }) => `${repo.toLowerCase()}:${sha}`

/**
 * One per kernel. The orchestrator's poll timer calls tick(), there is no timer in here. `state` says what became of
 * the condition, `wake_state` what became of telling the topic: '' none due, pending, sent, skipped (nobody to tell or
 * too late), failed (given up), unknown (the kernel died while sending, the wake ledger goes on from there).
 */
export function createExternalWaits({
  db, readCi, sendTopicMessage, clock = () => Date.now(), random = Math.random, log = null, emit = () => {},
  isStopping = () => false, wakeCarrier = () => '', chiefAgentFor = () => null, quotaPaused = () => false, canAutoRun = () => true,
}) {
  const sql = db.db
  let ticking = false
  let pausedUntil = 0 // no checks before this: GitHub throttles the account, not one repository

  const select = (where, ...params) => sql.prepare(`SELECT * FROM external_waits WHERE ${where}`).all(...params).map(mapWait)
  const count = (where, ...params) => sql.prepare(`SELECT COUNT(*) AS n FROM external_waits WHERE ${where}`).get(...params).n

  function transaction(fn) {
    sql.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      sql.exec('COMMIT')
      return out
    } catch (err) {
      try { sql.exec('ROLLBACK') } catch {}
      throw err
    }
  }

  // The one way out of `armed`. The condition in the UPDATE makes it happen once, however many ticks see the row.
  function end(wait, { state, reason, detail = wait.detail, errorStreak = wait.errorStreak, wakeState = 'pending' }) {
    if (!canTransition('armed', state)) throw new Error(`external wait: armed → ${state}`)
    const at = clock()
    const { changes } = sql.prepare(`
      UPDATE external_waits SET state = ?, reason = ?, last_detail_json = ?, error_streak = ?, wake_state = ?,
        next_check_at = ?, resolved_at = ?, updated_at = ?
      WHERE id = ? AND state = 'armed'
    `).run(state, reason, JSON.stringify(detail), errorStreak, wakeState, at, at, at, wait.id)
    if (changes) log?.info?.('[core] external wait ended', { waitId: wait.id, topicId: wait.topicId, state, reason })
    return changes > 0
  }

  // -- tool actions, all limited to the caller's topic --

  async function repoArg(args, topic) {
    const given = textArg(args, 'repo', 140)
    if (given) {
      if (!REPO_RE.test(given)) throw new Error('repo 必须是 owner/repo 格式')
      return given
    }
    const project = topic.projectId ? db.getProject(topic.projectId) : null
    const slug = parseGithubRepoInput(project?.githubRepo)?.slug
      || (project?.mode === 'repo' && project.repoPath ? (await detectGithubRemote(project.repoPath)).githubRepo : '')
    if (!REPO_RE.test(slug)) throw new Error('当前话题的项目没有可用的 GitHub 仓库，请显式传 repo（owner/repo）')
    return slug
  }

  async function arm(topicId, args = {}) {
    const topic = db.getTopic(topicId)
    if (!topic || topic.archived) throw new Error('话题不存在或已归档，不能创建等待')
    const kind = textArg(args, 'kind', 40) || EXTERNAL_WAIT_KINDS[0]
    if (!EXTERNAL_WAIT_KINDS.includes(kind)) throw new Error(`kind 只支持 ${EXTERNAL_WAIT_KINDS.join('、')}`)
    const sha = textArg(args, 'sha', 100).toLowerCase()
    if (!SHA_RE.test(sha)) throw new Error('sha 必须是 40 位完整提交 SHA，不接受短 SHA、分支或标签名')
    const note = oneLine(textArg(args, 'note', L.noteChars), L.noteChars)
    const todoId = textArg(args, 'todo_id', 100)
    if (todoId) {
      const todo = db.getTodo(todoId)
      if (!todo || (db.getTodoWatch(todoId)?.topicId || todo.topicId) !== topicId) throw new Error(`任务卡不存在或不属于本话题：${todoId}`)
    }
    const deadlineAt = deadlineArg(args, clock())
    const repo = await repoArg(args, topic)
    const dedupeKey = textArg(args, 'dedupeKey', L.dedupeKeyChars) || `${repo.toLowerCase()}:${sha}:${kind}`
    const id = `wait-${randomUUID().slice(0, 12)}`
    const now = clock()
    const replaced = transaction(() => {
      sql.prepare("DELETE FROM external_waits WHERE state <> 'armed' AND wake_state <> 'pending' AND updated_at < ?").run(now - L.keepEndedMs)
      const old = select("topic_id = ? AND dedupe_key = ? AND state = 'armed'", topicId, dedupeKey)
      for (const wait of old) end(wait, { state: 'cancelled', reason: `被新等待 ${id} 取代`, wakeState: '' })
      const inTopic = count("topic_id = ? AND state = 'armed'", topicId)
      if (inTopic >= L.armedPerTopic) {
        throw new Error(`本话题已有 ${inTopic} 条进行中的等待，达到上限 ${L.armedPerTopic}。请先用 action=list 查看，再用 action=cancel 取消不需要的`)
      }
      const inTotal = count("state = 'armed'")
      if (inTotal >= L.armedTotal) throw new Error(`全部话题共有 ${inTotal} 条进行中的等待，达到上限 ${L.armedTotal}，暂不能新建`)
      const recent = count("topic_id = ? AND created_at > ? AND json_extract(params_json, '$.sha') = ?", topicId, now - L.armsWindowMs, sha)
      if (recent >= L.armsPerCommit) {
        throw new Error(`本话题 24 小时内已为提交 ${sha} 创建 ${recent} 次等待，达到上限 ${L.armsPerCommit}。请把现状告诉用户，不要继续重复等待`)
      }
      sql.prepare(`
        INSERT INTO external_waits (id, topic_id, todo_id, kind, params_json, dedupe_key, note, next_check_at, deadline_at, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
      `).run(id, topicId, todoId, kind, JSON.stringify({ repo, sha }), dedupeKey, note, now, deadlineAt, now, now)
      return old.map(wait => wait.id)
    })
    return { wait: get(id), replaced }
  }

  function cancel(topicId, args = {}) {
    const waitId = textArg(args, 'waitId', 100)
    const dedupeKey = textArg(args, 'dedupeKey', L.dedupeKeyChars)
    if (Boolean(waitId) === Boolean(dedupeKey)) throw new Error('取消等待时 waitId 与 dedupeKey 必须且只能传一个')
    const [wait] = select(`topic_id = ? AND ${waitId ? 'id' : 'dedupe_key'} = ? AND state = 'armed'`, topicId, waitId || dedupeKey)
    if (!wait || !end(wait, { state: 'cancelled', reason: '由本话题取消', wakeState: '' })) {
      throw new Error(`本话题没有进行中的等待 ${waitId || dedupeKey}`)
    }
    return get(wait.id)
  }

  const list = topicId => select("topic_id = ? AND state = 'armed' ORDER BY created_at, id", topicId)
  const get = id => select('id = ?', id)[0] || null

  // -- wakes --

  function endWake(wait, wakeState) {
    sql.prepare("UPDATE external_waits SET wake_state = ?, updated_at = ? WHERE id = ? AND wake_state = 'pending'").run(wakeState, clock(), wait.id)
  }

  function wakeLater(wait, at) {
    sql.prepare("UPDATE external_waits SET next_check_at = ? WHERE id = ? AND wake_state = 'pending'").run(at, wait.id)
  }

  // The result is left in the topic as a system message. That starts no turn.
  function announce(wait, text, why, wakeState = 'sent') {
    const now = clock()
    const message = transaction(() => {
      endWake(wait, wakeState)
      db.appendWakeLog({ topicId: wait.topicId, trigger: TRIGGER, status: 'sent', summary: text, at: now })
      return db.appendTopicMessage(wait.topicId, {
        role: 'system', content: `${text}\n${why}`, meta: { kind: TRIGGER, trigger: TRIGGER, externalWaitId: wait.id }, createdAt: now,
      })
    })
    emit('core.topic.message', { topicId: wait.topicId, message })
    if (wakeState === 'sent') return
    log?.warn?.('[core] external wait not delivered to the Chief', { waitId: wait.id, topicId: wait.topicId, wakeState, why })
    if (wait.todoId) db.appendTodoTimeline(wait.todoId, `外部等待 ${wait.id} 的结果没有直接送达总管：${why}`, { at: now })
  }

  async function deliver(wait) {
    const now = clock()
    const topic = db.getTopic(wait.topicId)
    if (!topic || topic.archived) return endWake(wait, 'skipped')
    const text = buildWakeText(wait, { cardNumber: wait.todoId ? db.getTodo(wait.todoId)?.number : 0 })
    // Still pending although an attempt was made: an earlier process ended before it knew the outcome. Sending again
    // could wake twice.
    const earlier = wait.wakeId ? db.getWakeLog(wait.wakeId) : null
    if (earlier?.status === 'settled') return endWake(wait, 'sent')
    if (earlier && earlier.status !== 'dropped') {
      return announce(wait, text, '唤醒途中内核中断，是否送达不明：本等待不再重发，是否补发由唤醒台账决定。', 'unknown')
    }
    if (!topic.autopilot) return announce(wait, text, '话题未开 AUTO：已记下等待结果，不会自动开跑。')
    if (!canAutoRun()) return announce(wait, text, '内核未连接引擎：已记下等待结果，不会自动开跑。')
    const chief = chiefAgentFor(topic)
    if (chief && quotaPaused(chief, now)) {
      if (now - wait.resolvedAt < L.quotaHoldMs) return wakeLater(wait, now + L.quotaRecheckMs)
      return announce(wait, text, `总管额度暂停超过 ${L.quotaHoldMs / HOUR_MS} 小时：已记下等待结果，不会自动开跑。`)
    }
    const wakeKey = `${TRIGGER}:${wait.id}`
    const attempt = wait.wakeAttempts + 1
    const row = transaction(() => {
      const entry = db.appendWakeLog({ topicId: topic.id, trigger: TRIGGER, status: 'pending', summary: text, wakeKey, at: now })
      db.updateWakeLog(entry.id, { attempts: 1, attemptedAt: now })
      sql.prepare('UPDATE external_waits SET wake_attempts = ?, wake_started_at = ?, wake_id = ? WHERE id = ?').run(attempt, now, entry.id, wait.id)
      return entry
    })
    emit('core.wake', { topicId: topic.id, todoId: '', trigger: TRIGGER, wakeKey })
    try {
      const res = await sendTopicMessage({
        topicId: topic.id, content: text,
        meta: { automatedWake: true, trigger: TRIGGER, externalWaitId: wait.id, wakeKey, wakeId: row.id },
      })
      if (isStopping()) return
      if (!res?.queued) db.updateWakeLog(row.id, { status: 'delivered' }, { from: 'pending' })
    } catch (err) {
      if (isStopping()) return
      const error = clampText(String(err?.message || err), 200)
      // A turn that started carries the ledger row, or has moved it on. Then only what came after the start failed.
      if (!wakeCarrier(row.id) && db.getWakeLog(row.id)?.status === 'pending') {
        db.updateWakeLog(row.id, { status: 'dropped' }, { from: 'pending' })
        log?.warn?.('[core] external wait wake failed', { waitId: wait.id, topicId: topic.id, attempt, error })
        if (attempt >= L.wakeAttempts) return announce(wait, text, `唤醒总管 ${attempt} 次都没有送达，不再重试：${error}`, 'failed')
        return wakeLater(wait, clock() + L.wakeRetryMs[attempt - 1])
      }
    }
    endWake(wait, 'sent')
  }

  async function deliverDue() {
    for (const wait of select("wake_state = 'pending' AND next_check_at <= ? ORDER BY next_check_at, id", clock())) {
      if (isStopping()) return
      await deliver(wait)
    }
  }

  // -- checks --

  /** After a restart: whatever fell due meanwhile is not asked for all at once. */
  function recover() {
    const now = clock()
    for (const wait of select("state = 'armed' AND next_check_at <= ?", now)) {
      sql.prepare("UPDATE external_waits SET next_check_at = ? WHERE id = ? AND state = 'armed'")
        .run(now + Math.floor(random() * L.restartSpreadMs), wait.id)
    }
  }

  function closeOverdue() {
    const now = clock()
    for (const wait of select("state = 'armed' AND topic_id NOT IN (SELECT id FROM topics WHERE archived = 0)")) {
      end(wait, { state: 'cancelled', reason: '话题已归档或删除', wakeState: '' })
    }
    for (const wait of select("state = 'armed'")) {
      const expired = expireWait(wait, now)
      if (expired) end(wait, expired)
    }
  }

  function applyCheck(wait, result) {
    const now = clock()
    const next = advanceWait(wait, result, { now, random })
    if (next.state !== 'armed') return end(wait, next)
    sql.prepare(`
      UPDATE external_waits SET error_streak = ?, retry_streak = ?, next_check_at = ?, last_detail_json = ?, updated_at = ?
      WHERE id = ? AND state = 'armed'
    `).run(next.errorStreak, next.retryStreak, next.nextCheckAt, JSON.stringify(next.detail), now, wait.id)
    return false
  }

  async function runTick() {
    closeOverdue()
    await deliverDue()
    if (clock() < pausedUntil) return
    const commits = new Map() // waits of several topics for one commit share the request
    for (const wait of select("state = 'armed' AND next_check_at <= ? ORDER BY next_check_at, id", clock())) {
      commits.set(groupKey(wait), [...(commits.get(groupKey(wait)) || []), wait])
    }
    for (const waits of [...commits.values()].slice(0, L.checksPerTick)) {
      let result
      try {
        result = { ci: await readCi(waits[0].params) }
      } catch (err) {
        result = { error: { category: err?.category || 'retry', message: clampText(String(err?.message || err), 200) } }
      }
      if (isStopping()) return
      for (const wait of waits) applyCheck(wait, result)
      await deliverDue()
      if (isStopping()) return
      if (result.error?.category === 'rate_limited') {
        pausedUntil = clock() + retryBackoffMs(waits[0].retryStreak + 1)
        return
      }
    }
  }

  async function tick() {
    if (ticking || isStopping()) return
    ticking = true
    try {
      await runTick()
    } finally {
      ticking = false
    }
  }

  return { arm, cancel, list, get, tick, recover }
}
