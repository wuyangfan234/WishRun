// @tier integration @area schedules topics
// #429 wait_for_external：登记落库、只唤醒一次、防风暴上限、重启恢复、送达结果、gh 读取、真内核唤醒与权限。
// 时钟、随机数、GitHub 应答都由用例给定，不联网，不用固定等待。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine, NATIVE_MCP_TOOL_NAMES, openCoreDb } from '../src/core/index.mjs'
import { createExternalWaits, createGithubCiReader, EXTERNAL_WAIT_LIMITS as L } from '../src/core/external-waits.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { evaluatePermissionPolicy, REVIEWER_KERNEL_MCP_READ_TOOLS } from '../src/harness/acp/adapter.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { fakeGhEnv } from './helpers/spawn-env.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const T0 = Date.UTC(2026, 11, 25, 2, 0, 0) // 北京时间 10:00
const REPO = 'octo/demo'
const sha = n => n.toString(16).padStart(40, '0')
const SHA = sha(0xabc)

const NO_CHECKS = { checks: [], runs: [] }
function ci(conclusion, { head = SHA, status = 'completed' } = {}) {
  const url = `https://github.com/${REPO}/actions/runs/900`
  return {
    checks: [{ id: 1, name: 'unit', app: 'github-actions', status, conclusion, head_sha: head, url: `${url}/job/1` }],
    runs: [{ id: 900, name: 'CI', workflow: 7, event: 'push', status, conclusion, head_sha: head, url }],
  }
}
const ghError = (category, message) => Object.assign(new Error(message), { category })

/** One kernel's worth of waits on a real database. `boot()` again is the next kernel on the same file. */
function setup(t) {
  const { root, defer } = tempDir(t, 'ic-k429-')
  const world = {
    root, now: T0, answer: () => NO_CHECKS, reads: [], sent: [], events: [], warnings: [],
    send: async () => ({ queued: false }), stopping: false, quotaPaused: false, engine: true, carrier: '',
  }
  world.boot = () => {
    world.db?.close()
    world.stopping = false
    world.db = openCoreDb({ dataDir: join(root, 'data'), log: quiet })
    world.waits = createExternalWaits({
      db: world.db,
      clock: () => world.now,
      random: () => 0,
      log: { ...quiet, warn: (message, data) => world.warnings.push({ message, ...data }) },
      emit: (type, data) => world.events.push({ type, ...data }),
      readCi: async params => { world.reads.push(params); return world.answer(params) },
      sendTopicMessage: async message => { world.sent.push(message); return world.send(message) },
      isStopping: () => world.stopping,
      wakeCarrier: () => world.carrier,
      chiefAgentFor: () => ({ id: 'agent-chief' }),
      quotaPaused: () => world.quotaPaused,
      canAutoRun: () => world.engine,
    })
    return world.waits
  }
  defer(() => world.db.close())
  world.boot()
  world.topic = (input = {}) => world.db.createTopic({ title: 'k429', autopilot: true, ...input }).id
  world.arm = (topicId, over = {}) => world.waits.arm(topicId, { repo: REPO, sha: SHA, ...over })
  world.pass = async (ms, step = 15 * SECOND) => {
    for (const end = world.now + ms; world.now < end;) { world.now += step; await world.waits.tick() }
  }
  world.rows = (where = '1 = 1') => world.db.db.prepare(`SELECT * FROM external_waits WHERE ${where} ORDER BY created_at, id`).all()
  world.systemMessages = topicId => world.db.listTopicMessages(topicId, { limit: 50 }).messages.filter(m => m.role === 'system')
  return world
}

test('#429 通过后只唤醒一次：之后轮询再多次也不重发，消息带 SHA 与链接，唤醒账本记一条', async t => {
  const w = setup(t)
  const topicId = w.topic()
  const { wait } = await w.arm(topicId, { note: '等 1.4.0' })
  assert.equal(wait.state, 'armed')
  await w.pass(5 * MINUTE)
  assert.equal(w.sent.length, 0, '没有检查时不唤醒')
  assert.equal(w.waits.get(wait.id).state, 'armed')

  w.answer = () => ci(null, { status: 'in_progress' })
  await w.pass(5 * MINUTE)
  assert.equal(w.sent.length, 0)
  w.answer = () => ci('success')
  await w.pass(3 * HOUR)
  assert.equal(w.sent.length, 1)
  const [message] = w.sent
  assert.equal(message.topicId, topicId)
  assert.match(message.content, new RegExp(`^\\[外部等待完成\\] 仓库 ${REPO} 提交 ${SHA} 的 GitHub CI 全部通过`))
  assert.match(message.content, /备注：等 1\.4\.0$/)
  assert.deepEqual([message.meta.automatedWake, message.meta.trigger, message.meta.externalWaitId], [true, 'external_wait', wait.id])

  const done = w.waits.get(wait.id)
  assert.deepEqual([done.state, done.reason, done.wakeState, done.wakeAttempts], ['matched', 'ci_passed', 'sent', 1])
  const ledger = w.db.listWakeLog(10, { topicId })
  assert.deepEqual(ledger.map(r => [r.trigger, r.status]), [['external_wait', 'delivered']])
  const readsWhenDone = w.reads.length
  await w.pass(HOUR)
  assert.equal(w.reads.length, readsWhenDone, '结束后不再查询')
})

test('#429 未通过唤醒一次；其他提交的绿灯不算', async t => {
  const w = setup(t)
  const topicId = w.topic()
  w.answer = () => ci('success', { head: sha(0xdef) })
  const { wait } = await w.arm(topicId)
  await w.pass(20 * MINUTE)
  assert.deepEqual([w.sent.length, w.waits.get(wait.id).state], [0, 'armed'])
  w.answer = () => ci('failure')
  await w.pass(10 * MINUTE)
  assert.equal(w.sent.length, 1)
  assert.match(w.sent[0].content, /未通过：1 项检查中 1 项没有成功[^]*- unit（failure） https:\/\/github\.com/)
  assert.deepEqual([w.waits.get(wait.id).state, w.waits.get(wait.id).reason], ['failed', 'ci_failed'])
})

test('#429 查询次数随时间变疏：一小时不超过 25 次，重叠的轮询不会并发查询', async t => {
  const w = setup(t)
  await w.arm(w.topic(), { timeoutMinutes: 60 })
  await w.pass(59 * MINUTE)
  assert.ok(w.reads.length >= 12 && w.reads.length <= 25, `一小时查了 ${w.reads.length} 次`)

  const topicId = w.topic()
  await w.arm(topicId, { sha: sha(2) })
  let release
  w.reads.length = 0
  w.answer = () => new Promise(resolve => { release = resolve })
  const first = w.waits.tick()
  await waitUntil(() => release)
  await Promise.all([w.waits.tick(), w.waits.tick()])
  assert.equal(w.reads.length, 1)
  w.answer = () => NO_CHECKS
  release(NO_CHECKS)
  await first
})

test('#429 同话题同键：新等待取代旧等待，只剩一条，旧的不唤醒；不同话题互不影响', async t => {
  const w = setup(t)
  const [a, b] = [w.topic(), w.topic()]
  const first = (await w.arm(a)).wait
  const second = await w.arm(a, { repo: 'Octo/Demo', timeoutMinutes: 30 })
  const other = (await w.arm(b)).wait
  assert.deepEqual(second.replaced, [first.id], '仓库名不分大小写，视为同一条')
  assert.deepEqual([w.waits.get(first.id).state, w.waits.get(first.id).wakeState], ['cancelled', ''])
  assert.match(w.waits.get(first.id).reason, new RegExp(second.wait.id))
  assert.deepEqual(w.waits.list(a).map(x => x.id), [second.wait.id])
  assert.deepEqual(w.waits.list(b).map(x => x.id), [other.id])

  w.answer = () => ci('success')
  await w.pass(MINUTE)
  assert.deepEqual(w.sent.map(m => m.topicId).sort(), [a, b].sort(), '两个话题各一次')
  assert.equal(w.reads.length, 1, '同一提交只查一次')
})

test('#429 数据库自身保证同话题同键只有一条进行中，且状态只能取五种', async t => {
  const w = setup(t)
  const { wait } = await w.arm(w.topic())
  const copy = extra => w.db.db.prepare(`
    INSERT INTO external_waits (id, topic_id, kind, params_json, dedupe_key, state, next_check_at, deadline_at, created_at, updated_at)
    SELECT ?, topic_id, kind, params_json, dedupe_key, ?, next_check_at, deadline_at, created_at, updated_at FROM external_waits WHERE id = ?
  `).run(`wait-copy-${extra}`, extra, wait.id)
  assert.throws(() => copy('armed'), /UNIQUE/)
  assert.throws(() => copy('renewed'), /CHECK/)
  copy('matched')
})

test('#429 上限：每话题 20 条、全局 200 条，拒绝时说明数量且不动已有等待', async t => {
  const w = setup(t)
  const a = w.topic()
  for (let i = 1; i <= L.armedPerTopic; i++) await w.arm(a, { sha: sha(i) })
  await assert.rejects(w.arm(a, { sha: sha(99) }), /已有 20 条进行中的等待，达到上限 20/)
  assert.equal(w.waits.list(a).length, 20)
  const swapped = await w.arm(a, { sha: sha(1) })
  assert.equal(swapped.replaced.length, 1, '满额时仍可取代同键的一条')
  assert.equal(w.waits.list(a).length, 20)
  w.waits.cancel(a, { waitId: swapped.wait.id })
  await w.arm(a, { sha: sha(99) })

  for (let n = 1; n < L.armedTotal / L.armedPerTopic; n++) {
    const topicId = w.topic()
    for (let i = 1; i <= L.armedPerTopic; i++) await w.arm(topicId, { sha: sha(i) })
  }
  assert.equal(w.rows("state = 'armed'").length, 200)
  const last = w.topic()
  await assert.rejects(w.arm(last), /全部话题共有 200 条进行中的等待，达到上限 200/)
  assert.equal(w.waits.list(last).length, 0)
})

test('#429 醒来就重新登记的循环会被拦住：同话题同提交 24 小时最多 12 次，换键也算', async t => {
  const w = setup(t)
  const topicId = w.topic()
  w.answer = () => ci('success')
  let armed = 0
  let refused = null
  for (let i = 0; i < 97 && !refused; i++) {
    try {
      await w.arm(topicId, { dedupeKey: `loop-${i}`, timeoutMinutes: 5 })
      armed += 1
      await w.pass(MINUTE)
    } catch (err) { refused = err }
  }
  assert.equal(armed, L.armsPerCommit)
  assert.match(refused.message, /24 小时内已为提交 0+abc 创建 12 次等待，达到上限 12/)
  assert.equal(w.sent.length, L.armsPerCommit)
  await w.arm(topicId, { sha: sha(7) })

  const kept = (await w.arm(topicId, { sha: sha(8), dedupeKey: 'keep' })).wait
  await assert.rejects(w.arm(topicId, { dedupeKey: 'keep' }), /达到上限 12/)
  assert.equal(w.waits.get(kept.id).state, 'armed', '被拒绝时同键的旧等待还在')
  w.now += 24 * HOUR
  await w.arm(topicId)
})

test('#429 内核从不新建或续期等待：结束后行数不变', async t => {
  const w = setup(t)
  const topicId = w.topic()
  await w.arm(topicId, { sha: sha(1), timeoutMinutes: 5 })
  await w.arm(topicId, { sha: sha(2), timeoutMinutes: 10 })
  await w.pass(30 * HOUR, 5 * MINUTE)
  assert.deepEqual(w.rows().map(r => r.state), ['expired', 'expired'])
  assert.equal(w.sent.length, 2)
})

test('#429 参数校验：短 SHA、分支名、坏仓库名、越界时间、外部网址都拒绝，不落库', async t => {
  const w = setup(t)
  const topicId = w.topic()
  const bad = [
    [{ sha: 'abc1234' }, /40 位完整提交 SHA/], [{ sha: 'main' }, /40 位/], [{ sha: undefined }, /40 位/], [{ sha: 42 }, /sha 必须是字符串/],
    [{ repo: 'octo' }, /owner\/repo/], [{ repo: 'https://evil.example/a/b' }, /owner\/repo/], [{ repo: '../../user' }, /owner\/repo/],
    [{ repo: 'octo/..' }, /owner\/repo/], [{ repo: 'octo/demo?x=1' }, /owner\/repo/], [{ repo: '-x/demo' }, /owner\/repo/],
    [{ repo: undefined }, /没有可用的 GitHub 仓库/],
    [{ kind: 'url' }, /kind 只支持 github_ci/], [{ kind: 'shell' }, /kind 只支持/],
    [{ timeoutMinutes: 0 }, /1 至 1440/], [{ timeoutMinutes: 1441 }, /1 至 1440/], [{ timeoutMinutes: 1.5 }, /整数/], [{ timeoutMinutes: '5' }, /整数/],
    [{ deadline: '2026-12-25T09:59' }, /晚于现在/], [{ deadline: '2026-12-26T10:01' }, /最远只能到 24 小时后/], [{ deadline: 'tomorrow' }, /ISO 时间/],
    [{ deadline: '2026-12-25T11:00', timeoutMinutes: 5 }, /只能传一个/],
    [{ note: 'x'.repeat(201) }, /note 最多 200 字/], [{ dedupeKey: 'x'.repeat(201) }, /dedupeKey 最多 200 字/],
    [{ todo_id: 'td-missing' }, /任务卡不存在或不属于本话题/],
  ]
  for (const [over, message] of bad) await assert.rejects(w.arm(topicId, over), message, JSON.stringify(over))
  assert.equal(w.rows().length, 0)

  assert.equal((await w.arm(topicId)).wait.deadlineAt, T0 + HOUR, '默认 60 分钟')
  assert.equal((await w.arm(topicId, { deadline: '2026-12-25T18:00' })).wait.deadlineAt, T0 + 8 * HOUR, '不带时区按北京时间')
  assert.equal((await w.arm(topicId, { deadline: '2026-12-25T18:00:00Z' })).wait.deadlineAt, T0 + 16 * HOUR)
  assert.equal((await w.arm(topicId, { sha: 'ABC'.padStart(40, '0') })).wait.params.sha, SHA)
  w.db.updateTopic(topicId, { archived: true })
  await assert.rejects(w.arm(topicId), /已归档/)
})

test('#429 仓库默认取自话题所属项目', async t => {
  const w = setup(t)
  const project = w.db.createProject({ name: 'k429', githubRepo: 'octo/from-project' })
  const { wait } = await w.arm(w.topic({ projectId: project.id }), { repo: undefined })
  assert.equal(wait.params.repo, 'octo/from-project')
})

test('#429 取消只对本话题生效，取消后不再查询也不唤醒', async t => {
  const w = setup(t)
  const [a, b] = [w.topic(), w.topic()]
  const { wait } = await w.arm(a)
  assert.throws(() => w.waits.cancel(b, { waitId: wait.id }), /本话题没有进行中的等待/)
  assert.throws(() => w.waits.cancel(b, { dedupeKey: wait.dedupeKey }), /本话题没有/)
  assert.throws(() => w.waits.cancel(a, {}), /只能传一个/)
  assert.throws(() => w.waits.cancel(a, { waitId: wait.id, dedupeKey: wait.dedupeKey }), /只能传一个/)
  assert.equal(w.waits.cancel(a, { waitId: wait.id }).state, 'cancelled')
  assert.throws(() => w.waits.cancel(a, { waitId: wait.id }), /本话题没有/, '已结束的不能再取消')
  const again = (await w.arm(a)).wait
  assert.equal(w.waits.cancel(a, { dedupeKey: again.dedupeKey }).id, again.id)
  w.answer = () => ci('success')
  await w.pass(2 * HOUR)
  assert.deepEqual([w.reads.length, w.sent.length], [0, 0])
})

test('#429 查询途中被取消：迟到的结果不改状态、不唤醒', async t => {
  const w = setup(t)
  const topicId = w.topic()
  const { wait } = await w.arm(topicId)
  w.answer = () => { w.waits.cancel(topicId, { waitId: wait.id }); return ci('success') }
  await w.waits.tick()
  assert.equal(w.waits.get(wait.id).state, 'cancelled')
  await w.pass(HOUR)
  assert.equal(w.sent.length, 0)
})

test('#429 到截止时间没有结论：唤醒一次并写明没有检查', async t => {
  const w = setup(t)
  const { wait } = await w.arm(w.topic(), { timeoutMinutes: 10 })
  await w.pass(2 * HOUR)
  assert.equal(w.waits.get(wait.id).state, 'expired')
  assert.equal(w.sent.length, 1)
  assert.match(w.sent[0].content, /^\[外部等待超时\][^]*截止时间 2026-12-25 10:10（北京时间）[^]*该提交没有任何检查记录/)
  const lastRead = w.db.db.prepare('SELECT last_detail_json AS d FROM external_waits').get().d
  assert.ok(JSON.parse(lastRead).checkedAt >= wait.deadlineAt - 45 * SECOND, '截止前刚查过一次')
})

test('#429 重启：同一个库上接着等，停机期间到期的查询错开，已唤醒的不再唤醒', async t => {
  const w = setup(t)
  const topicId = w.topic()
  const done = (await w.arm(topicId, { sha: sha(1) })).wait
  w.answer = params => (params.sha === sha(1) ? ci('success', { head: sha(1) }) : NO_CHECKS)
  await w.pass(MINUTE)
  assert.equal(w.sent.length, 1)
  const open = (await w.arm(topicId, { sha: sha(2), timeoutMinutes: 120 })).wait

  w.now += 30 * MINUTE
  w.boot().recover()
  assert.deepEqual(w.waits.list(topicId).map(x => x.id), [open.id])
  assert.ok(w.waits.get(open.id).nextCheckAt >= w.now && w.waits.get(open.id).nextCheckAt <= w.now + L.restartSpreadMs)
  w.answer = params => ci('success', { head: params.sha })
  await w.pass(10 * MINUTE)
  w.boot().recover()
  await w.pass(HOUR)
  assert.equal(w.sent.length, 2)
  assert.deepEqual(w.sent.map(m => m.meta.externalWaitId), [done.id, open.id])
})

test('#429 重启时结论已写库但还没唤醒：下一个内核补上，且只补一次', async t => {
  const w = setup(t)
  const { wait } = await w.arm(w.topic())
  w.answer = () => { w.stopping = true; return ci('success') }
  await w.waits.tick()
  assert.equal(w.waits.get(wait.id).state, 'armed', '关停中不落结论')
  w.db.db.prepare("UPDATE external_waits SET state = 'matched', reason = 'ci_passed', wake_state = 'pending', resolved_at = ? WHERE id = ?").run(w.now, wait.id)
  w.boot().recover()
  await w.pass(HOUR)
  assert.equal(w.sent.length, 1)
})

test('#429 停机超过截止时间：1 小时内补一条超时，更久只改库', async t => {
  const w = setup(t)
  const topicId = w.topic()
  const late = (await w.arm(topicId, { sha: sha(1), timeoutMinutes: 5 })).wait
  const recent = (await w.arm(topicId, { sha: sha(2), timeoutMinutes: 60 })).wait
  w.now += 100 * MINUTE
  w.boot().recover()
  await w.pass(HOUR)
  assert.deepEqual([w.waits.get(late.id).state, w.waits.get(late.id).wakeState], ['expired', 'skipped'])
  assert.deepEqual([w.waits.get(recent.id).state, w.waits.get(recent.id).wakeState], ['expired', 'sent'])
  assert.deepEqual(w.sent.map(m => m.meta.externalWaitId), [recent.id])
  assert.equal(w.systemMessages(topicId).length, 0)
})

test('#429 确定没送达：隔 1、5 分钟再试，成功后停止', async t => {
  const w = setup(t)
  const topicId = w.topic()
  const { wait } = await w.arm(topicId)
  w.answer = () => ci('success')
  w.send = async () => { if (w.sent.length < 3) throw new Error('engine is starting'); return { queued: false } }
  const at = []
  for (let i = 0; i < 80; i++) { const n = w.sent.length; await w.pass(15 * SECOND); if (w.sent.length > n) at.push(w.now) }
  assert.deepEqual([at[1] - at[0], at[2] - at[1], at.length], [MINUTE, 5 * MINUTE, 3])
  assert.deepEqual([w.waits.get(wait.id).wakeState, w.waits.get(wait.id).wakeAttempts], ['sent', 3])
  assert.deepEqual(w.db.listWakeLog(10, { topicId }).map(r => r.status).sort(), ['delivered', 'dropped', 'dropped'])
})

test('#429 三次都没送达：停止重试，在话题、日志和任务卡留下记录', async t => {
  const w = setup(t)
  const topicId = w.topic()
  const project = w.db.createProject({ name: 'k429' })
  const card = w.db.createTodo({ projectId: project.id, topicId, title: '发版', kind: 'ops', spec: 'x' })
  const { wait } = await w.arm(topicId, { todo_id: card.id })
  w.answer = () => ci('success')
  w.send = async () => { throw new Error('no engine session') }
  await w.pass(6 * HOUR)
  assert.equal(w.sent.length, 3)
  assert.equal(w.waits.get(wait.id).wakeState, 'failed')
  assert.match(w.sent[0].content, new RegExp(`关联任务卡：#${card.number}`))
  const messages = w.systemMessages(topicId)
  assert.equal(messages.length, 1)
  assert.match(messages[0].content, /全部通过[^]*唤醒总管 3 次都没有送达，不再重试：no engine session/)
  assert.ok(w.warnings.some(x => x.waitId === wait.id && x.wakeState === 'failed'))
  assert.ok(w.db.getTodo(card.id).timeline.some(e => JSON.stringify(e).includes(wait.id)))
  assert.equal(w.db.listWakeLog(10, { topicId, status: ['pending', 'delivered'] }).length, 0, '账本里没有待补发的行')
})

test('#429 送达结果不明：不重发，写入话题与日志', async t => {
  const w = setup(t)
  const topicId = w.topic()
  const { wait } = await w.arm(topicId)
  w.answer = () => ci('success')
  w.send = async () => { w.stopping = true; throw new Error('kernel stopped') }
  await w.waits.tick()
  assert.equal(w.waits.get(wait.id).wakeState, 'pending')
  w.send = async () => ({ queued: false })
  for (let i = 0; i < 3; i++) { w.boot().recover(); await w.pass(HOUR) }
  assert.equal(w.sent.length, 1, '本等待不重发')
  assert.equal(w.waits.get(wait.id).wakeState, 'unknown')
  assert.equal(w.systemMessages(topicId).length, 1)
  assert.match(w.systemMessages(topicId)[0].content, /是否送达不明/)
  assert.equal(w.db.listWakeLog(10, { topicId, status: 'pending' }).length, 1, '唤醒账本仍持有这一条')
})

test('#429 中断前总管已经跑完那一轮：重启后直接记为已送达', async t => {
  const w = setup(t)
  const topicId = w.topic()
  const { wait } = await w.arm(topicId)
  w.answer = () => ci('success')
  w.send = async ({ meta }) => { w.db.updateWakeLog(meta.wakeId, { status: 'settled' }); w.stopping = true; return { queued: false } }
  await w.waits.tick()
  w.boot().recover()
  await w.pass(HOUR)
  assert.deepEqual([w.sent.length, w.waits.get(wait.id).wakeState, w.systemMessages(topicId).length], [1, 'sent', 0])
})

test('#429 回合已起跑后才抛错：算已送达，不重发', async t => {
  const w = setup(t)
  const { wait } = await w.arm(w.topic())
  w.answer = () => ci('success')
  w.carrier = 'topic'
  w.send = async () => { throw new Error('after launch') }
  await w.pass(HOUR)
  assert.deepEqual([w.sent.length, w.waits.get(wait.id).wakeState], [1, 'sent'])
})

test('#429 连续 5 次真实错误判失败并唤醒一次；4 次后成功则清零', async t => {
  const w = setup(t)
  const topicId = w.topic()
  const { wait } = await w.arm(topicId, { timeoutMinutes: 300 })
  w.answer = () => { if (w.reads.length === 5) return NO_CHECKS; throw ghError('fatal', 'Not Found (HTTP 404)') }
  await waitUntil(async () => { await w.pass(15 * SECOND); return w.reads.length === 9 })
  assert.deepEqual([w.waits.get(wait.id).state, w.waits.get(wait.id).errorStreak], ['armed', 4])
  await w.pass(HOUR)
  assert.equal(w.reads.length, 10)
  assert.deepEqual([w.waits.get(wait.id).state, w.waits.get(wait.id).reason, w.sent.length], ['failed', 'query_failed', 1])
  assert.match(w.sent[0].content, /^\[外部等待失败\][^]*连续 5 次出错[^]*Not Found \(HTTP 404\)/)
})

test('#429 限流：一直 429 也不判失败，只放慢，且所有提交一起停；恢复后照常得出结论', async t => {
  const w = setup(t)
  const topicId = w.topic()
  const one = (await w.arm(topicId, { sha: sha(1), timeoutMinutes: 600 })).wait
  const two = (await w.arm(topicId, { sha: sha(2), timeoutMinutes: 600 })).wait
  w.answer = () => { throw ghError('rate_limited', 'API rate limit exceeded (HTTP 429)') }
  await w.waits.tick()
  assert.equal(w.reads.length, 1, '第一个提交被限流后，第二个这次不查')
  await w.pass(45 * SECOND)
  assert.equal(w.reads.length, 1, '退避的一分钟内，已到期的第二个也不查')
  await w.pass(4 * HOUR)
  assert.ok(w.reads.length < 60, `4 小时查了 ${w.reads.length} 次`)
  for (const id of [one.id, two.id]) assert.deepEqual([w.waits.get(id).state, w.waits.get(id).errorStreak], ['armed', 0])
  w.answer = params => ci('success', { head: params.sha })
  await w.pass(HOUR)
  assert.equal(w.sent.length, 2)
})

test('#429 话题未开 AUTO、内核没有引擎：只留系统消息，不起跑', async t => {
  const w = setup(t)
  const manual = w.topic({ autopilot: false })
  await w.arm(manual)
  w.answer = () => ci('success')
  await w.pass(HOUR)
  assert.equal(w.sent.length, 0)
  assert.match(w.systemMessages(manual)[0].content, /全部通过[^]*未开 AUTO/)
  assert.equal(w.events.filter(e => e.type === 'core.topic.message').length, 1)

  w.engine = false
  const auto = w.topic()
  await w.arm(auto)
  await w.pass(HOUR)
  assert.equal(w.sent.length, 0)
  assert.equal(w.systemMessages(auto).length, 1)
})

test('#429 总管额度暂停：先留着，恢复后唤醒一次；超过 24 小时改留系统消息', async t => {
  const w = setup(t)
  const topicId = w.topic()
  await w.arm(topicId)
  w.answer = () => ci('success')
  w.quotaPaused = true
  await w.pass(3 * HOUR, MINUTE)
  assert.equal(w.sent.length, 0)
  w.quotaPaused = false
  await w.pass(HOUR, MINUTE)
  assert.equal(w.sent.length, 1)

  w.quotaPaused = true
  await w.arm(topicId, { sha: sha(3) })
  w.answer = params => ci('success', { head: params.sha })
  await w.pass(26 * HOUR, MINUTE)
  assert.equal(w.sent.length, 1)
  assert.equal(w.systemMessages(topicId).length, 1)
})

test('#429 话题归档则取消等待，删除话题、项目连同等待一起清掉，删卡只去掉标注', async t => {
  const w = setup(t)
  const project = w.db.createProject({ name: 'k429' })
  const [gone, archived, inProject, other] = [w.topic(), w.topic(), w.topic({ projectId: project.id }), w.topic()]
  const card = w.db.createTodo({ projectId: w.db.createProject({ name: 'keep' }).id, topicId: other, title: 'c', kind: 'ops', spec: 'x' })
  for (const id of [gone, archived, inProject]) await w.arm(id)
  const labelled = (await w.arm(other, { todo_id: card.id })).wait

  w.db.updateTopic(archived, { archived: true })
  await w.waits.tick()
  assert.equal(w.rows(`topic_id = '${archived}'`)[0].state, 'cancelled')
  w.db.deleteTopic(gone)
  assert.equal(w.rows(`topic_id = '${gone}'`).length, 0)
  w.db.deleteProjectCascade(project.id)
  assert.equal(w.rows(`topic_id = '${inProject}'`).length, 0)
  w.db.deleteTodoCascade(card.id)
  assert.deepEqual([w.waits.get(labelled.id).state, w.waits.get(labelled.id).todoId], ['armed', ''])
})

test('#429 旧库升级补表，user_version 仍为 0；30 天前结束的记录在登记时清掉', async t => {
  const w = setup(t)
  w.db.db.exec('DROP TABLE external_waits')
  w.boot()
  assert.equal(w.db.db.prepare('PRAGMA user_version').get().user_version, 0)
  const topicId = w.topic()
  await w.arm(topicId, { timeoutMinutes: 1 })
  await w.pass(10 * MINUTE)
  assert.equal(w.rows()[0].state, 'expired')
  w.now += 29 * 24 * HOUR
  await w.arm(topicId, { sha: sha(2), timeoutMinutes: 1440 })
  assert.equal(w.rows().length, 2)
  w.now += 24 * HOUR
  await w.arm(topicId, { sha: sha(3) })
  assert.equal(w.rows(`json_extract(params_json, '$.sha') = '${SHA}'`).length, 0)
  assert.equal(w.rows().length, 2)
})

// ---- gh ----

const FAKE_TOKEN = 'gho_' + 'Zk429FakeTokenValue0123456789abcd'

/** A stand-in for gh: answers from <dir>/<name>.json, which holds { checks, runs } or { fail: [stderr, status] }. */
function fakeGh(root) {
  const answerFile = join(root, 'gh-answer.json')
  const env = fakeGhEnv(root, 'gh-fake', `
    const fs = require('node:fs')
    const path = require('node:path')
    const args = [path.basename(process.argv[1]), ...process.argv.slice(2)]
    fs.appendFileSync(path.join(__dirname, 'gh-calls'), JSON.stringify(args) + '\\n')
    const answer = JSON.parse(fs.readFileSync(path.join(__dirname, 'gh-answer.json'), 'utf8'))
    if (answer.fail) { fs.writeSync(2, answer.fail[0]); process.exit(answer.fail[1]) }
    const rows = args.some(a => a.includes('/check-runs')) ? answer.checks : answer.runs
    fs.writeSync(1, answer.raw ?? rows.map(r => JSON.stringify(r) + '\\n').join(''))
    process.exit(0)
  `)
  return {
    env,
    answer: value => writeFileSync(answerFile, JSON.stringify(value)),
    calls: () => readFileSync(join(root, 'gh-calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line)),
  }
}

test('#429 gh 读取：只发两个固定的 GET，按行解析', async t => {
  const { root } = tempDir(t, 'ic-k429-gh-')
  const gh = fakeGh(root)
  gh.answer(ci('success'))
  const read = createGithubCiReader({ env: { ...process.env, ...gh.env } })
  assert.deepEqual(await read({ repo: REPO, sha: SHA }), ci('success'))
  const calls = gh.calls()
  assert.equal(calls.length, 2)
  for (const args of calls) assert.deepEqual([args[0], ...args.slice(1, 4)], ['api', '--method', 'GET', '--paginate'])
  assert.deepEqual(calls.map(args => args[4]).sort(), [
    `repos/${REPO}/actions/runs?head_sha=${SHA}&per_page=100`, `repos/${REPO}/commits/${SHA}/check-runs?per_page=100`,
  ])
})

test('#429 gh 出错：按状态码分类，凭据不进错误文本，找不到 gh 算真实错误', async t => {
  const { root } = tempDir(t, 'ic-k429-gh-')
  const gh = fakeGh(root)
  const read = createGithubCiReader({ env: { ...process.env, ...gh.env } })
  const cases = [
    [`gh: Not Found (HTTP 404) ${FAKE_TOKEN}`, 1, 'fatal'], ['gh: Bad credentials (HTTP 401)', 1, 'fatal'],
    ['gh: No commit found for SHA (HTTP 422)', 1, 'fatal'], ['To get started with GitHub CLI, please run:  gh auth login', 4, 'fatal'],
    ['gh: API rate limit exceeded (HTTP 403)', 1, 'rate_limited'], ['gh: Too Many Requests (HTTP 429)', 1, 'rate_limited'],
    ['gh: Bad Gateway (HTTP 502)', 1, 'retry'], ['dial tcp 127.0.0.1:443: connect: connection refused', 1, 'retry'],
  ]
  for (const [stderr, exitStatus, category] of cases) {
    gh.answer({ fail: [stderr, exitStatus] })
    await assert.rejects(read({ repo: REPO, sha: SHA }), err => {
      assert.equal(err.category, category, stderr)
      assert.equal(err.message.includes(FAKE_TOKEN), false)
      return true
    })
  }
  gh.answer({ raw: '<html>', checks: [], runs: [] })
  await assert.rejects(read({ repo: REPO, sha: SHA }), err => err.category === 'retry')
  const missing = createGithubCiReader({ env: { ...process.env, INFINITE_CODE_GH_BIN: join(root, 'nowhere'), PATH: root } })
  await assert.rejects(missing({ repo: REPO, sha: SHA }), err => err.category === 'fatal' && /gh/.test(err.message))
})

// ---- The real kernel ----

function makeRuntime() {
  let seq = 0
  const sessions = new Map()
  return {
    runs: [],
    createSession(input) { const id = `sess-${++seq}`; sessions.set(id, { id, ...input }); return sessions.get(id) },
    getSession: id => sessions.get(id) || null,
    isRunning: () => false,
    setSessionModelConfig() {},
    run(id, prompt) { const runId = `run-${++seq}`; this.runs.push({ sessionId: id, prompt: String(prompt), runId }); return { status: 'accepted', session_id: id, run_id: runId } },
    stop: async () => ({ ok: true }),
    messages: () => ({ messages: [] }),
  }
}

async function mcp(url, method, params) {
  const res = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return (await res.json()).result
}

test('#429 真内核：总管经 MCP 登记，内核轮询读到通过后起跑一轮，账本结清，不再重复', async t => {
  const { root, defer } = tempDir(t, 'ic-k429-kernel-')
  const gh = fakeGh(root)
  gh.answer(NO_CHECKS)
  const saved = Object.fromEntries(Object.keys(gh.env).map(name => [name, process.env[name]]))
  Object.assign(process.env, gh.env)
  defer(() => { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value } })

  let now = Date.now()
  const runtime = makeRuntime()
  const engine = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, log: quiet, clock: () => now, schedulePollMs: 20,
  })
  defer(() => engine.dispose())
  const bridge = createMcpBridge({ tools: engine.tools, makeRun: identity => ({ identity }), log: quiet })
  await bridge.listen(0)
  defer(() => bridge.close())

  const topic = engine.db.createTopic({ title: '发版', autopilot: true })
  engine.db.updateTopic(topic.id, { sessionId: runtime.createSession({ title: 'chief' }).id })
  const call = async args => {
    // The token of the topic's present session: the wake may start the Chief in a new one, the wait stays with the topic.
    const url = bridge.urlFor(bridge.issueToken({ sessionId: engine.db.getTopic(topic.id).sessionId }))
    const result = await mcp(url, 'tools/call', { name: 'wait_for_external', arguments: args })
    return { isError: Boolean(result.isError), text: result.content.map(c => c.text).join('\n') }
  }

  const armed = await call({ repo: REPO, sha: SHA, timeoutMinutes: 30, note: '真内核' })
  assert.equal(armed.isError, false, armed.text)
  assert.match(armed.text, /"state":"armed"/)
  assert.match(armed.text, /"deadline":"\d{4}-\d{2}-\d{2} \d{2}:\d{2}（北京时间）"/)
  const waitId = /"waitId":"([^"]+)"/.exec(armed.text)[1]
  const { externalWaits } = engine.orchestrator
  await waitUntil(() => externalWaits.get(waitId).detail.checkedAt, { label: '首次查询' })
  assert.equal(runtime.runs.length, 0, '没有检查时不起跑')
  assert.match((await call({ action: 'list' })).text, /"total":1/)

  gh.answer(ci('success'))
  now += MINUTE
  await waitUntil(() => runtime.runs.length === 1, { label: '总管起跑' })
  assert.match(runtime.runs[0].prompt, new RegExp(`GitHub CI 全部通过[^]*${SHA}/checks[^]*备注：真内核`))
  await waitUntil(() => externalWaits.get(waitId).wakeState === 'sent', { label: '送达落库' })
  const { sessionId, runId } = runtime.runs[0]
  await engine.handleRuntimeEvent({ type: 'run.completed', data: { session_id: sessionId, run_id: runId } })
  assert.deepEqual(engine.db.listWakeLog(10, { topicId: topic.id }).map(r => [r.trigger, r.status]), [['external_wait', 'settled']])

  const calls = gh.calls().length
  now += HOUR
  for (let i = 0; i < 5; i++) await externalWaits.tick()
  assert.deepEqual([runtime.runs.length, gh.calls().length], [1, calls])
  assert.match((await call({ action: 'list' })).text, /"total":0/)
})

test('#429 工具登记与权限：写工具，只有总管会话能用，未知参数拒绝，话题取自会话', async t => {
  const { root, defer } = tempDir(t, 'ic-k429-tool-')
  const engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), adapters: new Map(), log: quiet })
  defer(() => engine.dispose())
  const tool = engine.tools.get('wait_for_external')
  assert.equal(NATIVE_MCP_TOOL_NAMES.at(-1), 'wait_for_external')
  assert.equal(tool.readOnly, false)
  assert.equal(tool.inputSchema.additionalProperties, false)
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(),
    ['action', 'deadline', 'dedupeKey', 'kind', 'note', 'repo', 'sha', 'timeoutMinutes', 'todo_id', 'waitId'])
  assert.equal(REVIEWER_KERNEL_MCP_READ_TOOLS.includes('wait_for_external'), false)
  assert.equal(evaluatePermissionPolicy({
    sessionRole: 'reviewer', policy: 'allow', toolCall: { kind: 'other', title: 'mcp__infinite-code__wait_for_external' },
  }).effectivePolicy, 'reject')

  const { db } = engine
  const project = db.createProject({ name: 'k429' })
  const [mine, other] = ['chief-a', 'chief-b'].map(sessionId => {
    const topic = db.createTopic({ title: sessionId, autopilot: false, projectId: project.id })
    return db.updateTopic(topic.id, { sessionId }) || db.getTopic(topic.id)
  })
  const card = db.createTodo({ projectId: project.id, topicId: mine.id, title: 'c', kind: 'code', spec: 'x' })
  db.updateTodo(card.id, { sessionId: 'builder', phase: 'building' })
  const as = sessionId => args => tool.execute(args, { identity: { sessionId } })
  const args = { repo: REPO, sha: SHA }

  for (const sessionId of ['builder', 'nobody', '']) {
    for (const action of ['arm', 'cancel', 'list']) {
      const refused = await as(sessionId)({ ...args, action })
      assert.equal(refused.ok, false, `${sessionId} ${action}`)
      assert.match(refused.error, /权限不足/)
    }
  }
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM external_waits').get().n, 0)

  const chief = as('chief-a')
  assert.match((await chief({ ...args, topicId: other.id })).error, /不支持参数：topicId/)
  assert.match((await chief({ ...args, url: 'https://x.example', command: 'ls' })).error, /不支持参数：url、command/)
  assert.match((await chief({ ...args, action: 'renew' })).error, /action 只能是/)
  assert.match((await chief({ repo: REPO, sha: 'abc123' })).error, /40 位完整提交 SHA/)

  const armed = await chief({ ...args, todo_id: card.id })
  assert.equal(armed.ok, true, armed.error)
  assert.equal(armed.data.wait.todoId, card.id)
  assert.match(armed.data.notice, /未开 AUTO/)
  assert.equal(engine.orchestrator.externalWaits.get(armed.data.wait.waitId).topicId, mine.id)
  const again = await chief(args)
  assert.deepEqual(again.data.replaced, [armed.data.wait.waitId])
  assert.equal((await as('chief-b')({ action: 'list' })).data.total, 0)
  assert.equal((await as('chief-b')({ action: 'cancel', waitId: again.data.wait.waitId })).ok, false)
  assert.equal((await chief({ action: 'cancel', waitId: again.data.wait.waitId })).data.wait.state, 'cancelled')
  assert.equal((await chief({ action: 'list' })).data.total, 0)
})
