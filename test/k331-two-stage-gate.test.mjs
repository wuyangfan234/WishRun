// @tier integration @area merge
// #331 两段式测试门禁：审查前跑受影响的测试，合入前补跑全量。真 Git、真 SQLite、真子进程，夹具见 helpers/merge-kernel.mjs。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildDeliverySnapshot } from '../src/core/cards.mjs'
import { runDeterministicTestGate } from '../src/core/gate-runner.mjs'
import {
  MAX_MERGE_GATE_RUNS, SNAPSHOT_BLOCKERS, affectedGateNote, isNonFullTestCommand, lastMergeMark, mergeEligibility, preReviewGate,
  selectAffectedTests, stampGateScope, testCommandDigest,
} from '../src/core/two-stage-gate.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { SUBSET, clickMerge, git, head, setup } from './helpers/merge-kernel.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

test('#331 受影响的测试通过即可送审，批准后对同一提交跑完全量才自动合入', async t => {
  const env = await setup(t)
  const { ctl, repo } = env
  const base = head(repo)
  const built = await env.build('card-a')
  const sha = head(built.worktreePath)

  assert.equal(built.phase, 'review')
  assert.deepEqual(ctl.runs(), [`affected ${sha}`], '审查前只跑受影响的测试')
  assert.equal(built.testGate.scope, 'affected')
  assert.equal(built.testGate.exitCode, 0)
  assert.equal(built.testGate.headSha, sha)
  assert.deepEqual(built.testGate.selection, { files: 1, total: 3, base })
  assert.match(built.testGate.summary, /affected tests 1\/3, full run before merge$/)
  const started = () => env.events.filter(e => e.type === 'core.todo.gate.started').map(e => e.data)
  assert.equal(started().length, 1)
  assert.equal(started()[0].scope, 'affected')
  assert.equal(started()[0].command, `npm run --silent test:affected -- --base ${base}`)
  assert.match(env.wakes(built.id).at(-1)[1], /合入前内核会对合并后的结果跑全量测试/)

  ctl.set('full.hold')
  await env.review(built.id)
  await ctl.fullStarted(1)
  const gating = env.todo(built.id)
  assert.equal(gating.phase, 'merging')
  assert.equal(gating.review.verdict, 'APPROVED')
  assert.equal(gating.reviewSha, sha)
  assert.equal(gating.mergeCommitSha || '', '')
  assert.equal(head(repo), base, '全量还没通过，主分支不能动')
  assert.deepEqual(env.marks(built.id), ['merge.queued', 'merge.gate'])

  ctl.clear('full.hold')
  await env.phase(built.id, 'done')
  const done = env.todo(built.id)
  assert.equal(head(repo, 'main^2'), sha)
  assert.equal(done.mergeCommitSha, head(repo))
  assert.deepEqual(ctl.runs(), [`affected ${sha}`, `full ${sha}`])
  assert.equal(done.testGate.scope, 'full')
  assert.equal(done.testGate.stage, 'merge')
  assert.equal(done.testGate.exitCode, 0)
  assert.equal(done.testGate.headSha, sha)
  assert.equal(done.testGate.preReview.scope, 'affected')
  assert.deepEqual(started().map(e => e.scope), ['affected', 'full'])
  await waitUntil(() => env.triggers(built.id).includes('merged'), { label: 'merged wake' })
  assert.equal(env.triggers(built.id).filter(x => x === 'merged').length, 1)
  assert.equal(env.triggers(built.id).includes('gate_failed'), false)
})

test('#331 批准后全量失败：不合入，转 failed 并只唤醒一次；retry_merge 后重跑全量才能合入', async t => {
  const env = await setup(t)
  const { ctl, repo } = env
  const base = head(repo)
  const { id, worktreePath } = await env.build('card-a')
  const sha = head(worktreePath)
  ctl.set('full.rc', 5)
  await env.review(id)
  await env.phase(id, 'failed')
  await waitUntil(() => env.triggers(id).includes('gate_failed'), { label: 'gate_failed wake' })
  const failed = env.todo(id)
  assert.equal(head(repo), base)
  assert.equal(failed.mergeCommitSha || '', '')
  assert.equal(failed.testGate.stage, 'merge')
  assert.equal(failed.testGate.exitCode, 5)
  assert.equal(failed.failedCount, 1)
  assert.equal(failed.lastError, failed.testGate.summary)
  assert.equal(failed.review.verdict, 'APPROVED')
  assert.equal(env.triggers(id).filter(x => x === 'gate_failed').length, 1)
  assert.equal(env.triggers(id).includes('merge_failed'), false)
  assert.equal(env.events.filter(e => e.type === 'core.todo.gate.failed').length, 1)

  await assert.rejects(env.o.mergeBuild({ todoId: id }), /测试门禁未通过（exitCode=5），拒绝合入/)
  assert.equal(ctl.fullRuns(), 2, '首次失败原地重跑 1 次；同一提交已有失败记录，不再消耗一次全量')

  await env.o.retryMerge({ todoId: id })
  assert.equal(env.todo(id).phase, 'review')
  assert.equal(env.todo(id).testGate.scope, 'affected')
  await assert.rejects(env.o.mergeBuild({ todoId: id }), /测试门禁未通过（exitCode=5），拒绝合入/)
  assert.equal(ctl.fullRuns(), 4)
  assert.equal(head(repo), base)

  await env.o.retryMerge({ todoId: id })
  ctl.set('full.rc', 0)
  await env.o.mergeBuild({ todoId: id })
  assert.equal(env.todo(id).phase, 'done')
  assert.equal(head(repo, 'main^2'), sha)
  assert.equal(ctl.fullRuns(), 5)
})

test('#331 手动合入受同一守卫：批准后不自动动作，全量失败拒绝，通过才合入', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const base = head(repo)
  const { id, worktreePath } = await env.build('card-a')
  const sha = head(worktreePath)
  await env.review(id)
  await env.phase(id, 'review')
  assert.deepEqual(env.marks(id), [])
  assert.equal(ctl.fullRuns(), 0)

  const snap = (await env.o.getDeliverySnapshot({ todoId: id })).snapshot
  assert.equal(snap.testGate.scope, 'affected')
  assert.equal(snap.testGate.selectedFiles, 1)
  assert.equal(snap.testGate.totalFiles, 3)
  assert.equal(snap.testGate.fullRunBeforeMerge, true)
  const card = env.db.listCards({ todoId: id, kind: 'delivery' }).cards.at(-1)
  assert.match(card.body, /确认后先补跑全量测试/)
  assert.match(card.body, /测试门禁：通过（rc=0.*受影响的测试 1\/3 个文件，合入前补跑全量）/)

  ctl.set('full.rc', 1)
  await assert.rejects(env.o.mergeBuild({ todoId: id }), /测试门禁未通过（exitCode=1），拒绝合入/)
  assert.equal(env.todo(id).phase, 'failed')
  assert.equal(head(repo), base)

  await env.o.retryMerge({ todoId: id })
  ctl.set('full.rc', 0)
  await env.o.mergeBuild({ todoId: id })
  assert.equal(env.todo(id).phase, 'done')
  assert.equal(head(repo, 'main^2'), sha)
  const after = (await env.o.getDeliverySnapshot({ todoId: id })).snapshot
  assert.equal(after.testGate.scope, 'full')
  assert.equal('fullRunBeforeMerge' in after.testGate, false)
})

test('#331 受影响的测试失败时照旧停在 failed，不送审也不跑全量', async t => {
  const env = await setup(t)
  env.ctl.set('affected.rc', 1)
  const built = await env.build('card-a')
  assert.equal(built.phase, 'failed')
  assert.equal(built.testGate.scope, 'affected')
  assert.equal(built.testGate.exitCode, 1)
  assert.equal(env.ctl.fullRuns(), 0)
  assert.equal(env.triggers(built.id).filter(x => x === 'gate_failed').length, 1)
})

test('#331 受影响的测试不可用时，审查前直接跑全量；同一提交合入时不再重跑', async t => {
  const env = await setup(t)
  const { ctl } = env
  const cases = [
    ['fallback', { 'select.out': JSON.stringify({ ...SUBSET, fallback: true, reason: '公共文件变化' }) }, /公共文件变化/, 0],
    ['empty', { 'select.out': JSON.stringify({ ...SUBSET, files: [] }) }, /受影响清单为空/, 0],
    ['error', { 'select.rc': '1' }, /选择命令失败（rc=1）/, 0],
    ['not-run', { 'affected.rc': '2' }, /受影响的测试未能执行（rc=2）/, 1],
  ]
  for (const [name, files, reason, affectedRuns] of cases) {
    for (const [file, content] of Object.entries(files)) ctl.set(file, content)
    const before = ctl.runs().length
    const built = await env.build(`card-${name}`)
    const sha = head(built.worktreePath)
    assert.equal(built.phase, 'review', name)
    assert.equal(built.testGate.scope, 'full', name)
    assert.equal(built.testGate.exitCode, 0, name)
    assert.match(built.testGate.selection.reason, reason, name)
    assert.ok(built.timeline.some(e => reason.test(e.event) && /改跑全量/.test(e.event)), name)
    const expected = [...Array(affectedRuns).fill(`affected ${sha}`), `full ${sha}`]
    assert.deepEqual(ctl.runs().slice(before), expected, name)
    for (const file of Object.keys(files)) ctl.clear(file)
    await env.review(built.id)
    await env.phase(built.id, 'done')
    assert.deepEqual(ctl.runs().slice(before), expected, `${name}：审查前已有同一提交的全量结果`)
  }
})

test('#331 全量结果只对它测过的提交有效：审查绑定的新提交要重跑全量', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const base = head(repo)
  ctl.set('select.rc', 1)
  const { id, worktreePath } = await env.build('card-a')
  const v1 = head(worktreePath)
  writeFileSync(join(worktreePath, 'later.txt'), 'later\n')
  git(worktreePath, 'add', 'later.txt')
  git(worktreePath, 'commit', '-m', 'v2')
  const v2 = head(worktreePath)
  await env.review(id)
  await env.phase(id, 'review')
  assert.equal(env.todo(id).reviewSha, v2)
  assert.equal(env.todo(id).testGate.headSha, v1)
  assert.equal(env.todo(id).testGate.scope, 'full')

  ctl.set('full.rc', 1)
  await assert.rejects(env.o.mergeBuild({ todoId: id }), /测试门禁未通过/)
  assert.deepEqual(ctl.runs(), [`full ${v1}`, `full ${v2}`, `full ${v2}`])
  assert.equal(head(repo), base, 'v1 的全量通过不能替 v2 作数')

  await env.o.retryMerge({ todoId: id })
  ctl.set('full.rc', 0)
  await env.o.mergeBuild({ todoId: id })
  assert.equal(head(repo, 'main^2'), v2)
  assert.equal(env.todo(id).testGate.headSha, v2)
})

test('#331 全量期间分支多出提交：结果作废，退回待处理并唤醒，主分支不动', async t => {
  const env = await setup(t)
  const { ctl, repo } = env
  const base = head(repo)
  const { id, worktreePath } = await env.build('card-a')
  ctl.set('full.commit', worktreePath)
  await env.review(id)
  await waitUntil(() => env.marks(id).at(-1) === 'merge.stopped', { label: 'merge stopped', timeoutMs: 20_000 })
  await waitUntil(() => env.wakes(id).some(([, text]) => /自动合入未能完成/.test(text)), { label: 'stopped wake' })
  assert.equal(env.todo(id).phase, 'review')
  assert.equal(head(repo), base)
  assert.equal(env.todo(id).testGate.scope, 'affected', '作废的结果不写进门禁记录')
  assert.match(env.todo(id).timeline.findLast(e => e.kind === 'merge.stopped').event, /HEAD/)
  assert.equal(env.triggers(id).includes('gate_failed'), false)
  ctl.clear('full.commit')
  await assert.rejects(env.o.mergeBuild({ todoId: id }), /审查/)
  assert.equal(ctl.fullRuns(), 1, '审查绑定的已不是当前提交，先重新审查，不白跑全量')
})

test('#331 基准一直在变时，重跑到上限就停下交还，不无限跑也不合入', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const { id, worktreePath } = await env.build('card-a')
  await env.review(id)
  await env.phase(id, 'review')
  ctl.set('full.commit', repo)
  await assert.rejects(env.o.mergeBuild({ todoId: id }), new RegExp(`已连续重跑 ${MAX_MERGE_GATE_RUNS} 次`))
  assert.equal(ctl.fullRuns(), MAX_MERGE_GATE_RUNS)
  assert.equal(env.todo(id).phase, 'review')
  assert.equal(env.marks(id).at(-1), 'merge.stopped')
  assert.throws(() => git(repo, 'merge-base', '--is-ancestor', head(worktreePath), 'main'))
})

test('#331 旧的单段记录没有范围字段，按全量读取，提交一致时直接合入', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const { id, worktreePath, testGate } = await env.build('card-a')
  const sha = head(worktreePath)
  const { scope, selection, ...legacy } = testGate
  env.db.updateTodo(id, { testGate: { ...legacy, summary: 'npm test | exit 0' } })
  await env.review(id)
  await env.phase(id, 'review')
  assert.equal((await env.o.getDeliverySnapshot({ todoId: id })).snapshot.testGate.scope, 'full')
  await env.o.mergeBuild({ todoId: id })
  assert.equal(ctl.fullRuns(), 0)
  assert.equal(head(repo, 'main^2'), sha)
})

test('#331 重启前已批准、还没轮到的自动合入在启动后补上；反复被打断则停下', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const queued = await env.build('card-queued')
  const worn = await env.build('card-worn')
  for (const { id } of [queued, worn]) {
    await env.review(id)
    await env.phase(id, 'review')
  }
  env.db.updateProject(env.project.id, { autoMergeAfterReview: true })
  const mark = (id, kind, extra = {}) => env.db.appendTodoTimeline(id, kind, { kind, headSha: env.todo(id).reviewSha, ...extra })
  mark(queued.id, 'merge.queued')
  for (let i = 0; i < 4; i += 1) mark(worn.id, 'merge.interrupted', { auto: true })
  await env.restart()
  await env.core.startupRecovery
  await env.phase(queued.id, 'done')
  assert.equal(head(repo, 'main^2'), head(repo, env.todo(queued.id).reviewSha))
  assert.equal(env.todo(worn.id).phase, 'review')
  assert.equal(env.marks(worn.id).at(-1), 'merge.stopped')
  assert.equal(env.wakes(worn.id).filter(([, text]) => /已 4 次被内核重启打断/.test(text)).length, 1)
  assert.equal(ctl.fullRuns(), 1)
})

test('#331 merge_build 等不到全量时先返回，结果靠唤醒送达；失败只唤醒一次', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl } = env
  const ok = await env.build('card-ok')
  const bad = await env.build('card-bad')
  for (const { id } of [ok, bad]) {
    await env.review(id)
    await env.phase(id, 'review')
  }
  for (const [card, rc, phase, trigger] of [[ok, 0, 'done', 'merged'], [bad, 1, 'failed', 'gate_failed']]) {
    ctl.set('full.hold')
    ctl.set('full.rc', rc)
    const res = await env.o.dispatchMerge({ todoId: card.id }, { waitMs: 50 })
    assert.equal(res.mergePending, true)
    await env.phase(card.id, 'merging')
    await assert.rejects(env.o.mergeBuild({ todoId: card.id }), err => err.status === 409)
    ctl.clear('full.hold')
    await env.phase(card.id, phase)
    await waitUntil(() => env.triggers(card.id).includes(trigger), { label: trigger })
    assert.equal(env.triggers(card.id).filter(x => x === trigger).length, 1)
  }
  const quick = await env.build('card-quick')
  await env.review(quick.id)
  await env.phase(quick.id, 'review')
  ctl.set('full.rc', 0)
  const res = await env.core.tools.get('merge_build').execute({ todo_id: quick.id }, { identity: { sessionId: '' } })
  assert.doesNotMatch(JSON.stringify(res), /mergePending/)
  assert.equal(env.todo(quick.id).phase, 'done')
})

test('#331 用户在看板确认合入：全量一开始就返回；没合成且审查仍有效时重新给出交付卡', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const openCards = id => env.db.listCards({ todoId: id, kind: 'delivery' }).cards.filter(c => c.status === 'open')
  const { id } = await env.build('card-a')
  await env.review(id)
  await env.phase(id, 'review')
  ctl.set('full.hold')
  ctl.set('full.commit', repo)
  const [card] = openCards(id)
  let res = null
  env.core.dispatchRpc('resolve-card', { cardId: card.id, offerId: card.offerId, action: 'approve_merge' })
    .then(value => { res = value }, error => { res = { error } })
  await waitUntil(() => res, { label: 'click answered while the full gate is still held', timeoutMs: 20_000 })
  assert.equal(res.error, undefined)
  assert.equal(res.card.status, 'resolved')
  assert.equal(env.todo(id).phase, 'merging')
  assert.equal(openCards(id).length, 0)
  ctl.clear('full.hold')
  await waitUntil(() => env.wakes(id).some(([, text]) => /合入未完成.*已连续重跑/.test(text)), { label: 'stopped wake', timeoutMs: 20_000 })
  assert.equal(env.todo(id).phase, 'review')
  assert.equal(openCards(id).length, 1)

  ctl.clear('full.commit')
  await clickMerge(env, id)
  await env.phase(id, 'done')
  assert.equal(head(repo, 'main^2'), head(repo, env.todo(id).reviewSha))
  await waitUntil(() => env.triggers(id).includes('merged'), { label: 'merged wake' })
  assert.equal(env.triggers(id).filter(x => x === 'merged').length, 1)
})

test('#331 看门狗巡检补结算出一个批准时，不等它的全量跑完', async t => {
  const env = await setup(t)
  const { ctl, runtime } = env
  const { id, worktreePath } = await env.build('card-a')
  const session = runtime.createSession({ title: 'review', role: 'reviewer' })
  env.db.updateTodo(id, { phase: 'reviewing', reviewSessionId: session.id })
  const now = Date.now()
  runtime.db.prepare('INSERT INTO runs (id, session_id, status, input, ended_at, created_at, topic_id, todo_id) VALUES (?,?,?,?,?,?,?,?)')
    .run('run-k331', session.id, 'completed', '审查', now, now, '', id)
  runtime.db.prepare('INSERT INTO settlement_outbox (run_id, session_id, topic_id, todo_id, terminal_kind, payload_json, created_at, applied_at) VALUES (?,?,?,?,?,?,?,NULL)')
    .run('run-k331', session.id, '', id, 'completed', JSON.stringify({
      version: 1, stage: 'review', todoId: id, reply: '核对无误。\nVERDICT: APPROVED', targetHeadSha: head(worktreePath),
    }), now)
  ctl.set('full.hold')
  await env.o.tickWatchdog()
  assert.equal(env.todo(id).review?.verdict, 'APPROVED')
  assert.notEqual(env.todo(id).phase, 'done', '全量还压着，巡检已经返回')
  await ctl.fullStarted(1)
  ctl.clear('full.hold')
  await env.phase(id, 'done')
})

test('#331 全量期间停止任务卡：中止测试，退回待处理，不合入', async t => {
  const env = await setup(t)
  const { ctl, repo } = env
  const base = head(repo)
  const { id } = await env.build('card-a')
  ctl.set('full.hold')
  await env.review(id)
  await ctl.fullStarted(1)
  await env.o.cancelBuild({ todoId: id })
  await waitUntil(() => env.marks(id).at(-1) === 'merge.stopped', { label: 'stopped' })
  assert.equal(env.todo(id).phase, 'review')
  assert.equal(head(repo), base)
  assert.equal(env.todo(id).failedCount || 0, 0)
  assert.equal(env.triggers(id).includes('gate_failed'), false)
  assert.equal(env.openCard(id), null, '用户已取消合入，不再作为失败催办')
})

const FULL_V2 = `"${process.execPath}" full.cjs v2`

test('#331 批准后清空 testCommand：手动、看板、重启恢复都不合入；恢复配置并跑完全量才合入', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const base = head(repo)
  const command = env.project.testCommand
  const subset = await env.approved('card-subset')
  ctl.set('select.rc', 1)
  const full = await env.approved('card-full')
  ctl.clear('select.rc')
  assert.deepEqual([subset.testGate.scope, full.testGate.scope], ['affected', 'full'])
  const before = ctl.runs()

  for (const { id } of [subset, full]) assert.deepEqual((await env.readiness(id)).blockers, [])
  const offer = env.openCard(subset.id)
  env.set({ testCommand: '' })
  await assert.rejects(env.core.dispatchRpc('resolve-card', { cardId: offer.id, offerId: offer.offerId, action: 'approve_merge' }), err => err.status === 409)
  assert.match(env.openCard(subset.id).body, /暂时不能合入.*testCommand 已变更/, '交付卡换成当前事实')
  for (const { id } of [subset, full]) {
    const { ready, blockers, check } = await env.readiness(id)
    assert.deepEqual([ready, blockers, check.reasonCode], [false, ['test_command_cleared'], 'test_command_cleared'])
    for (const caller of ['chief', 'user']) {
      await assert.rejects(env.o.mergeBuild({ todoId: id, caller }), err => err.message === check.message && /testCommand 已变更/.test(err.message))
    }
    const viaTool = await env.core.tools.get('merge_build').execute({ todo_id: id }, { identity: { sessionId: '' } })
    assert.equal(viaTool.ok, false)
    assert.match(viaTool.error, /testCommand 已变更/)
    await assert.rejects(clickMerge(env, id), /testCommand 已变更/)
    env.queueAutoMerge(id)
  }
  env.set({ autoMergeAfterReview: true })
  await env.restart()
  await env.core.startupRecovery
  for (const { id, testGate } of [subset, full]) {
    assert.equal(env.todo(id).phase, 'review')
    assert.equal(env.todo(id).mergeCommitSha || '', '')
    assert.equal(env.todo(id).testGate.scope, testGate.scope)
    assert.equal(env.marks(id).at(-1), 'merge.stopped')
    assert.equal(env.wakes(id).filter(([, text]) => /testCommand 已变更/.test(text)).length, 1)
  }
  assert.deepEqual(ctl.runs(), before)
  assert.equal(head(repo), base)

  env.set({ testCommand: command })
  assert.deepEqual(await env.readiness(subset.id), {
    ready: true, blockers: [], check: { ok: false, reasonCode: 'gate_not_full', message: '审查前只跑了受影响的测试', needsFullRun: true },
  })
  await env.o.mergeBuild({ todoId: subset.id })
  assert.equal(env.todo(subset.id).phase, 'done')
  assert.deepEqual(ctl.runs().slice(before.length), [`full ${head(repo, 'main^2')}`])
})

test('#331 批准后换成另一条 testCommand：旧的子集和全量记录都不作数，按新命令跑完全量才合入', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const command = env.project.testCommand
  for (const [title, selectRc] of [['card-subset', 0], ['card-full', 1]]) {
    env.set({ testCommand: command })
    ctl.set('select.rc', selectRc)
    const { id, worktreePath } = await env.approved(title)
    const sha = head(worktreePath)
    const base = head(repo)
    const before = ctl.runs().length
    env.set({ testCommand: FULL_V2 })
    const { ready, blockers, check } = await env.readiness(id)
    assert.deepEqual([ready, blockers, check.needsFullRun], [false, ['test_command_changed'], true], title)
    ctl.set('full.rc', 1)
    await assert.rejects(env.o.mergeBuild({ todoId: id }), /测试门禁未通过（exitCode=1）/)
    assert.equal(head(repo), base, `${title}：新命令没通过，旧命令的通过记录不能顶替`)
    assert.ok(env.todo(id).timeline.some(e => e.kind === 'merge.gate' && /testCommand 已变更/.test(e.event)), title)
    await env.o.retryMerge({ todoId: id })
    ctl.set('full.rc', 0)
    await env.o.mergeBuild({ todoId: id })
    assert.equal(env.todo(id).phase, 'done')
    assert.equal(head(repo, 'main^2'), sha)
    assert.deepEqual(ctl.runs().slice(before), Array(3).fill(`full ${sha} v2`), title)
    assert.equal(env.todo(id).testGate.testCommandDigest, testCommandDigest(FULL_V2), title)
  }
})

test('#331 全量期间改 testCommand：换命令就按新命令重跑，清空就停下；失败后清空也绕不过去', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const command = env.project.testCommand
  const swapped = await env.approved('card-swapped')
  const cleared = await env.approved('card-cleared')
  const base = head(repo)

  ctl.set('full.hold')
  const stopping = env.o.mergeBuild({ todoId: cleared.id }).then(() => null, err => err)
  await ctl.fullStarted(1)
  env.set({ testCommand: '' })
  ctl.clear('full.hold')
  assert.match(String((await stopping)?.message), /testCommand 已变更/)
  assert.equal(env.todo(cleared.id).phase, 'review')
  assert.equal(env.marks(cleared.id).at(-1), 'merge.stopped')
  assert.equal(head(repo), base)

  env.set({ testCommand: FULL_V2 })
  ctl.set('full.rc', 1)
  await assert.rejects(env.o.mergeBuild({ todoId: cleared.id }), /测试门禁未通过/)
  await waitUntil(() => env.triggers(cleared.id).includes('gate_failed'), { label: 'gate_failed wake' })
  env.set({ testCommand: '' })
  await env.o.retryMerge({ todoId: cleared.id })
  assert.deepEqual((await env.readiness(cleared.id)).blockers, ['test_command_cleared'])
  await assert.rejects(env.o.mergeBuild({ todoId: cleared.id }), /testCommand 已变更/)
  assert.equal(env.triggers(cleared.id).filter(x => x === 'gate_failed').length, 1)
  assert.equal(head(repo), base)

  env.set({ testCommand: command })
  ctl.set('full.rc', 0)
  ctl.set('full.hold')
  const merging = env.o.mergeBuild({ todoId: swapped.id })
  await ctl.fullStarted(4)
  env.set({ testCommand: FULL_V2 })
  ctl.clear('full.hold')
  await merging
  const sha = head(repo, 'main^2')
  assert.equal(env.todo(swapped.id).phase, 'done')
  assert.deepEqual(ctl.runs().filter(line => line.startsWith(`full ${sha}`)), [`full ${sha}`, `full ${sha} v2`])
})

// Previews and selections in the forms an operator would type them. All of them exit 0 in the test repository.
const PREVIEWS = [
  'npm run --silent test:affected -- --json',
  'npm run test:affected -- --list',
  'node scripts/test-affected.mjs --json',
  'npm run --silent test:affected',
]

test('#331 批准后把 testCommand 换成选测或预览命令：手动、看板、重启恢复都不合入，也不拿它当全量跑', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const base = head(repo)
  const command = env.project.testCommand
  const subset = await env.approved('card-subset')
  ctl.set('select.rc', 1)
  const full = await env.approved('card-full')
  ctl.clear('select.rc')
  const before = ctl.runs()

  for (const [n, testCommand] of PREVIEWS.entries()) {
    env.set({ testCommand, autoMergeAfterReview: false })
    for (const { id } of [subset, full]) {
      const { ready, blockers, check } = await env.readiness(id)
      assert.equal(ready, false, testCommand)
      assert.ok(blockers.includes('test_command_not_full'), testCommand)
      assert.deepEqual([check.ok, check.needsFullRun, check.reasonCode], [false, false, 'test_command_not_full'], testCommand)
      for (const caller of ['chief', 'user']) {
        await assert.rejects(env.o.mergeBuild({ todoId: id, caller, force: caller === 'user' }), /testCommand 为选测\/预览命令，不能作为全量门禁/, testCommand)
      }
      const viaTool = await env.core.tools.get('merge_build').execute({ todo_id: id }, { identity: { sessionId: '' } })
      assert.equal(viaTool.ok, false)
      assert.match(viaTool.error, /不能作为全量门禁/)
      await assert.rejects(clickMerge(env, id), /不能作为全量门禁/)
      env.queueAutoMerge(id)
    }
    env.set({ autoMergeAfterReview: true })
    await env.restart()
    await env.core.startupRecovery
    for (const { id, testGate } of [subset, full]) {
      const card = env.todo(id)
      assert.deepEqual([card.phase, card.mergeCommitSha || '', card.testGate.scope], ['review', '', testGate.scope], testCommand)
      assert.equal(env.marks(id).at(-1), 'merge.stopped', testCommand)
      assert.equal(env.wakes(id).filter(([trigger, text]) => trigger === 'review_approved' && /不能作为全量门禁/.test(text)).length, n + 1, testCommand)
    }
  }
  assert.equal(ctl.previewsAsGate(), 0, '预览命令一次也没有被当成门禁执行')
  assert.deepEqual(ctl.runs(), before)
  assert.equal(head(repo), base)

  // A record an earlier kernel stamped `full` for a preview speaks for that command only.
  const { selection, ...gate } = env.todo(subset.id).testGate
  env.db.updateTodo(subset.id, { testGate: { ...gate, scope: 'full', testCommandDigest: testCommandDigest(PREVIEWS[0]) } })
  env.set({ testCommand: PREVIEWS[0], autoMergeAfterReview: false })
  await assert.rejects(env.o.mergeBuild({ todoId: subset.id }), /不能作为全量门禁/)
  env.set({ testCommand: command })
  await env.o.mergeBuild({ todoId: subset.id })
  assert.equal(env.todo(subset.id).phase, 'done')
  assert.deepEqual(ctl.runs().slice(before.length), [`full ${head(repo, 'main^2')}`])
})

test('#331 全量跑到一半把 testCommand 换成预览命令：重核时拒绝合入，退回待处理', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const base = head(repo)
  const command = env.project.testCommand
  let runs = 0
  for (const mode of ['auto', 'chief']) {
    const { id } = await env.approved(`card-${mode}`)
    ctl.set('full.hold')
    env.set({ autoMergeAfterReview: mode === 'auto' })
    const merging = env.o.mergeBuild({ todoId: id, autoMerged: mode === 'auto' }).then(() => null, err => err)
    await ctl.fullStarted(runs += 1)
    env.set({ testCommand: PREVIEWS[0] })
    ctl.clear('full.hold')
    assert.match(String((await merging)?.message), /不能作为全量门禁/, mode)
    assert.deepEqual([env.todo(id).phase, env.marks(id).at(-1)], ['review', 'merge.stopped'], mode)
    assert.equal(head(repo), base, mode)
    assert.equal(ctl.previewsAsGate(), 0, mode)
    env.set({ testCommand: command, autoMergeAfterReview: false })
  }
})

test('#331 项目一直配的是预览命令：门禁记录不算全量，合入被拒；改回全量命令后补跑通过才合入', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const base = head(repo)
  const command = env.project.testCommand
  env.set({ testCommand: PREVIEWS[0] })
  ctl.set('select.out', JSON.stringify({ ...SUBSET, fallback: true, reason: '公共文件变化' }))
  const { id, testGate } = await env.approved('card-a')
  assert.deepEqual([testGate.scope, testGate.exitCode, testGate.testCommandDigest], ['partial', 0, testCommandDigest(PREVIEWS[0])])
  assert.equal(env.events.find(e => e.type === 'core.todo.gate.started').data.scope, 'partial')
  assert.ok(env.todo(id).timeline.some(e => /testCommand 为选测\/预览命令，不能作为全量门禁/.test(e.event)))
  assert.ok(env.wakes(id).some(([, text]) => /不算全量测试/.test(text)))
  const { snapshot } = await env.o.getDeliverySnapshot({ todoId: id })
  assert.equal(snapshot.testGate.scope, 'partial')
  assert.deepEqual([snapshot.deliveryState.readyToMerge, snapshot.deliveryState.blockingReasons], [false, ['test_command_not_full']])
  assert.match(env.openCard(id).body, /暂时不能合入.*不能作为全量门禁/)
  const previews = ctl.previewsAsGate()
  await assert.rejects(env.o.mergeBuild({ todoId: id }), /不能作为全量门禁/)
  assert.deepEqual([ctl.previewsAsGate(), ctl.fullRuns(), head(repo)], [previews, 0, base])

  env.set({ testCommand: command })
  await env.o.mergeBuild({ todoId: id })
  assert.equal(env.todo(id).phase, 'done')
  assert.deepEqual(ctl.runs(), [`full ${head(repo, 'main^2')}`])
})

test('#331 工作树目录没了：快照不说就绪，守卫同样拒绝', async t => {
  const env = await setup(t, { autoMerge: false })
  const { id, worktreePath } = await env.approved('card-a')
  assert.equal((await env.readiness(id)).ready, true)
  rmSync(worktreePath, { recursive: true, force: true })
  const { ready, blockers, check } = await env.readiness(id)
  assert.deepEqual([ready, blockers, check.reasonCode], [false, ['worktree_dirty'], 'worktree_unreadable'])
  for (const caller of ['chief', 'user']) await assert.rejects(env.o.mergeBuild({ todoId: id, caller, force: true }), err => err.message === check.message)
  assert.equal(env.ctl.fullRuns(), 0)
  assert.equal(env.todo(id).phase, 'review')
})

test('#331 没配 testCommand 时构建的卡：全量失败后清空配置再 retry_merge 也不合入', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const command = env.project.testCommand
  const base = head(repo)
  env.set({ testCommand: '' })
  const { id } = await env.approved('card-a')
  const plain = await env.approved('card-plain')
  assert.equal(env.todo(id).testGate.executed, false)
  env.set({ testCommand: command })
  ctl.set('full.rc', 1)
  await assert.rejects(env.o.mergeBuild({ todoId: id }), /测试门禁未通过/)
  env.set({ testCommand: '' })
  await env.o.retryMerge({ todoId: id })
  await assert.rejects(env.o.mergeBuild({ todoId: id }), /testCommand 已变更/)
  assert.equal(head(repo), base)
  await env.o.mergeBuild({ todoId: plain.id })
  assert.equal(env.todo(plain.id).phase, 'done', '从头到尾都没有测试命令的项目照旧按审查结论合入')
})

test('#331 补跑全量代替不了审查：返工或未审的提交，总管和自动合入都合不进去', async t => {
  for (const confirmUnreviewedMerge of [false, true]) {
    const env = await setup(t, { autoMerge: false })
    const { ctl, repo } = env
    env.db.updateSettings({ confirmUnreviewedMerge })
    const base = head(repo)
    const reworked = await env.build('card-reworked')
    await env.review(reworked.id, 'CHANGES_REQUESTED')
    await env.phase(reworked.id, 'review')
    const fixed = env.commit(reworked.worktreePath, 'fix.txt')
    const unreviewed = await env.build('card-unreviewed')
    // The branch moved after its approval, and the new commit already has a full pass on record.
    const moved = await env.approved('card-moved')
    const later = env.commit(moved.worktreePath, 'later.txt')
    const { selection, ...gate } = moved.testGate
    env.db.updateTodo(moved.id, { testGate: { ...gate, scope: 'full', headSha: later } })
    const before = ctl.runs()

    for (const { id } of [reworked, unreviewed, moved]) {
      const attempts = [
        { todoId: id },
        { todoId: id, autoMerged: true },
        { todoId: id, autoMerged: true, caller: 'user', confirmUnreviewed: true },
        { todoId: id, force: true, confirmUnreviewed: true },
      ]
      for (const input of attempts) await assert.rejects(env.o.mergeBuild(input), /审查/)
      const viaTool = await env.core.tools.get('merge_build').execute({ todo_id: id }, { identity: { sessionId: '' } })
      assert.equal(viaTool.ok, false)
      env.db.appendTodoTimeline(id, '已排队自动合入', { kind: 'merge.queued', headSha: head(env.todo(id).worktreePath) })
    }
    env.set({ autoMergeAfterReview: true })
    await env.restart()
    await env.core.startupRecovery
    for (const { id } of [reworked, unreviewed, moved]) assert.equal(env.todo(id).phase, 'review')
    assert.equal(head(repo), base)
    assert.deepEqual(ctl.runs(), before, '没有当前提交的有效审查，不先白跑全量')

    // The user, and nobody else, may merge exactly the commit they were shown; the full run is still owed.
    env.set({ autoMergeAfterReview: false })
    assert.deepEqual((await env.readiness(unreviewed.id)).blockers, ['review_not_approved'])
    if (confirmUnreviewedMerge) await assert.rejects(env.o.mergeBuild({ todoId: unreviewed.id, caller: 'user' }), /再次确认/)
    const confirmed = head(env.todo(unreviewed.id).worktreePath)
    await env.o.mergeBuild({ todoId: unreviewed.id, caller: 'user' })
    assert.equal(head(repo, 'main^2'), confirmed)
    assert.deepEqual(ctl.runs().slice(before.length), [`full ${confirmed}`])
    assert.ok(env.todo(unreviewed.id).timeline.some(e => (confirmUnreviewedMerge ? /用户已确认合入未审查分支/ : /无独立审查快照/).test(e.event)))

    env.set({ autoMergeAfterReview: true })
    assert.equal(env.todo(reworked.id).reviewSha || '', '')
    await env.review(reworked.id)
    await env.phase(reworked.id, 'done')
    assert.equal(head(repo, 'main^2'), fixed)
  }
})

test('#331 全量跑完再核一次审查：期间结论失效就停下，不合入', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  env.db.updateSettings({ confirmUnreviewedMerge: false })
  const base = head(repo)
  const { id } = await env.approved('card-a')
  env.set({ autoMergeAfterReview: true })
  const rejected = { review: { ...env.todo(id).review, verdict: 'CHANGES_REQUESTED' }, reviewSha: '' }
  for (const [n, { caller = 'chief', ...patch }] of [
    rejected,
    { review: { ...env.todo(id).review, stale: true } },
    { reviewSha: base },
    // The user clicked on an approved commit; that is no consent to an unreviewed one.
    { caller: 'user', ...rejected },
  ].entries()) {
    const { review, reviewSha } = env.todo(id)
    ctl.set('full.hold')
    const merging = env.o.mergeBuild({ todoId: id, caller, autoMerged: n === 1 }).then(() => null, err => err)
    await ctl.fullStarted(n + 1)
    env.db.updateTodo(id, patch)
    ctl.clear('full.hold')
    assert.match(String((await merging)?.message), /审查/)
    assert.equal(env.todo(id).phase, 'review')
    assert.equal(env.marks(id).at(-1), 'merge.stopped')
    assert.equal(head(repo), base)
    const { selection, ...gate } = env.todo(id).testGate
    env.db.updateTodo(id, { review, reviewSha, testGate: { ...gate, scope: 'affected' } })
  }
})

test('#331 未审合入只认用户本人对当前提交的确认；确认后换了提交要重新确认', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const base = head(repo)
  const { id, worktreePath } = await env.build('card-a')
  const v1 = head(worktreePath)
  await assert.rejects(env.o.mergeBuild({ todoId: id, caller: 'user' }), /再次确认/)
  assert.equal(env.todo(id).unreviewedMergeAskSha, v1)
  await assert.rejects(env.o.mergeBuild({ todoId: id }), /审查/, '用户问过一次，不等于总管可以合')
  await assert.rejects(env.o.mergeBuild({ todoId: id, autoMerged: true }), /审查/)
  const v2 = env.commit(worktreePath, 'later.txt')
  await assert.rejects(env.o.mergeBuild({ todoId: id, caller: 'user' }), /再次确认/)
  assert.equal(env.todo(id).unreviewedMergeAskSha, v2)
  assert.equal(ctl.fullRuns(), 0)

  ctl.set('full.commit', worktreePath)
  await assert.rejects(env.o.mergeBuild({ todoId: id, caller: 'user' }), /HEAD/)
  assert.equal(head(repo), base)
  assert.equal(env.todo(id).phase, 'review')
  ctl.clear('full.commit')
  await assert.rejects(env.o.mergeBuild({ todoId: id, caller: 'user' }), /再次确认/, '确认的是 v2，不是全量期间多出来的提交')
  const v3 = head(worktreePath)
  await env.o.mergeBuild({ todoId: id, caller: 'user' })
  assert.equal(env.todo(id).phase, 'done')
  assert.equal(head(repo, 'main^2'), v3)
  assert.equal(ctl.runs().at(-1), `full ${v3}`, '未审合入同样要过全量')
})

test('#331 排队后才要求确认 UI 或放行部署：重启恢复不合入，停在 review 并给出交付卡；用户确认后才合入', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const base = head(repo)
  const pending = await env.approved('page.css')
  const confirmed = await env.approved('other.css')
  const deploy = await env.approved('card-deploy')
  env.db.updateTodo(deploy.id, { kind: 'deploy' })
  for (const { id } of [pending, confirmed, deploy]) env.queueAutoMerge(id)
  env.set({ autoMergeAfterReview: true, requireUiConfirm: true, requireHumanForDeploy: true })
  env.db.updateTodo(confirmed.id, { uiConfirmedAt: Date.now(), uiConfirmedSha: env.todo(confirmed.id).reviewSha })
  await env.restart()
  await env.core.startupRecovery
  await env.phase(confirmed.id, 'done')
  const merged = head(repo)
  assert.notEqual(merged, base, '已对当前提交确认过 UI 的卡照常恢复合入')
  assert.equal(env.todo(deploy.id).phase, 'review')
  assert.equal(env.marks(deploy.id).at(-1), 'merge.stopped')
  assert.equal(env.openCard(deploy.id).facts.deliveryState.deployPending, true)
  assert.ok(env.wakes(deploy.id).some(([, text]) => /部署红线/.test(text)))

  const { id } = pending
  const { snapshot } = await env.o.getDeliverySnapshot({ todoId: id })
  assert.equal(snapshot.deliveryState.uiConfirmPending, true)
  assert.equal(env.todo(id).phase, 'review')
  assert.equal(env.todo(id).mergeCommitSha || '', '')
  assert.equal(env.marks(id).at(-1), 'merge.stopped')
  assert.equal(env.openCard(id).facts.deliveryState.uiConfirmPending, true)
  assert.equal(env.wakes(id).filter(([trigger, text]) => trigger === 'review_approved' && /待人工确认/.test(text)).length, 1)
  const runs = ctl.fullRuns()
  await assert.rejects(env.o.mergeBuild({ todoId: id }), /UI 改动/)
  assert.equal(ctl.fullRuns(), runs, '等人确认时不先跑全量')
  assert.equal(head(repo), merged)

  const card = env.openCard(id)
  await env.core.dispatchRpc('resolve-card', { cardId: card.id, offerId: card.offerId, action: 'confirm_ui' })
  assert.equal(env.todo(id).uiConfirmedSha, env.todo(id).reviewSha)
  await env.o.mergeBuild({ todoId: id })
  assert.equal(env.todo(id).phase, 'done')
  assert.equal(head(repo, 'main^2'), env.todo(id).uiConfirmedSha)
})

test('#331 全量期间出现待人工确认的事项：自动合入和转后台的 merge_build 都停下，交回用户', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  env.set({ requireHumanForDeploy: false })
  const base = head(repo)
  const cases = [
    ['ui', /UI 改动/, () => env.set({ requireUiConfirm: true }), () => env.set({ requireUiConfirm: false })],
    ['deploy', /部署/, () => env.set({ requireHumanForDeploy: true }), () => env.set({ requireHumanForDeploy: false })],
  ]
  let runs = 0
  for (const [name, reason, demand, withdraw] of cases) {
    for (const mode of ['auto', 'chief']) {
      const { id } = await env.approved(`${name}-${mode}.css`)
      if (name === 'deploy') env.db.updateTodo(id, { kind: 'deploy' })
      ctl.set('full.hold')
      if (mode === 'auto') {
        env.set({ autoMergeAfterReview: true })
        await env.review(id)
      } else {
        assert.equal((await env.o.dispatchMerge({ todoId: id }, { waitMs: 50 })).mergePending, true)
      }
      await ctl.fullStarted(runs += 1)
      demand()
      ctl.clear('full.hold')
      await waitUntil(() => env.marks(id).at(-1) === 'merge.stopped', { label: `${name} ${mode} stopped`, timeoutMs: 20_000 })
      await waitUntil(() => env.wakes(id).some(([trigger, text]) => trigger === 'review_approved' && reason.test(text)), { label: `${name} ${mode} wake` })
      assert.equal(env.todo(id).phase, 'review', `${name} ${mode}`)
      assert.equal(head(repo), base, `${name} ${mode}`)
      assert.equal(env.todo(id).testGate.scope, 'full', '全量结果仍然有效，确认后不必重跑')
      const state = env.openCard(id).facts.deliveryState
      assert.equal(name === 'ui' ? state.uiConfirmPending : state.deployPending, true, `${name} ${mode}`)
      env.set({ autoMergeAfterReview: false })
      withdraw()
    }
  }
})

test('#331 全量期间项目关掉自动合入：不再自动合入，交回总管', async t => {
  const env = await setup(t)
  const { ctl, repo } = env
  const base = head(repo)
  const { id } = await env.build('card-a')
  ctl.set('full.hold')
  await env.review(id)
  await ctl.fullStarted(1)
  env.set({ autoMergeAfterReview: false })
  ctl.clear('full.hold')
  await waitUntil(() => env.wakes(id).some(([, text]) => /已关闭自动合入/.test(text)), { label: 'stopped wake', timeoutMs: 20_000 })
  assert.equal(env.todo(id).phase, 'review')
  assert.equal(head(repo), base)
  await env.o.mergeBuild({ todoId: id })
  assert.equal(env.todo(id).phase, 'done')
  assert.equal(ctl.fullRuns(), 1)
})

test('#331 子集没跑起来改跑全量时，看板上的命令和事件跟着换', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl } = env
  ctl.set('affected.rc', 127)
  ctl.set('full.hold')
  const building = env.build('card-a')
  await ctl.fullStarted(1)
  const command = env.project.testCommand
  const started = env.events.filter(e => e.type === 'core.todo.gate.started').map(e => e.data)
  assert.deepEqual(started.map(e => e.scope), ['affected', 'full'])
  assert.equal(started[1].command, command)
  const live = env.events.filter(e => e.type === 'core.todo.activity').at(-1).data.liveActivity
  assert.equal(live.currentCommand, command.slice(0, live.currentCommand.length))
  assert.match(live.currentCommand, /full\.cjs/)
  ctl.clear('full.hold')
  assert.equal((await building).phase, 'review')
})

test('#331 规则：选择结果的取舍', async t => {
  const { root } = tempDir(t, 'ic-k331-select-')
  const base = 'a'.repeat(40)
  const select = (script, options = {}) => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: script ? { 'test:affected': script } : {} }))
    return selectAffectedTests({ cwd: root, base, timeoutMs: 20_000, ...options })
  }
  const print = report => {
    writeFileSync(join(root, 'report.json'), typeof report === 'string' ? report : JSON.stringify(report))
    return select('cat report.json #')
  }
  assert.equal(await select(''), null, '项目没有入口：不算回退，直接按全量跑')
  assert.deepEqual(await print(SUBSET), { command: `npm run --silent test:affected -- --base ${base}`, files: 1, total: 3, base })
  assert.match((await select('cat report.json #', { base: 'main; rm -rf x' })).reason, /对比基线/)
  assert.match((await select('exit 3 #')).reason, /rc=3/)
  assert.match((await print('not json')).reason, /无法解析/)
  assert.match((await print({ ...SUBSET, total: undefined })).reason, /无法解析/)
  assert.match((await print({ ...SUBSET, files: [] })).reason, /为空/)
  assert.match((await print({ ...SUBSET, fallback: true, reason: '未知影响面' })).reason, /未知影响面/)
  assert.match((await print({ ...SUBSET, total: 1 })).reason, /已是全部测试/)

  // #367 选择器说明怎么选的，内核照抄合格的部分，畸形字段丢掉但不影响使用。
  const tiers = { unit: { files: 1, total: 1 }, render: { files: 0, total: 2 } }
  assert.deepEqual(await print({ ...SUBSET, strategy: 'wide', tiers, smoke: 1 }),
    { command: `npm run --silent test:affected -- --base ${base}`, files: 1, total: 3, base, strategy: 'wide', tiers, smoke: 1 })
  assert.deepEqual(await print({ ...SUBSET, strategy: '全量 <b>', tiers: { unit: { files: 5, total: 1 }, 'x y': { files: 0, total: 0 } }, smoke: '3' }), await print(SUBSET))
})

const HEAD_SHA = 'b'.repeat(40)
const TIP = 'c'.repeat(40)
const FULL_GATE = { executed: true, exitCode: 0, summary: 'ok', headSha: HEAD_SHA, scope: 'full', baseDrift: { baseTipSha: TIP } }
const APPROVED = { review: { verdict: 'APPROVED' }, reviewSha: HEAD_SHA }
// Everything in order: an approved, clean commit with a full pass on the current base tip.
const judge = (gate, over = {}) => mergeEligibility({
  gate, testCommand: 'npm test', headSha: HEAD_SHA, clean: true, baseBranch: 'main', baseTip: TIP, ...APPROVED, ...over,
})

test('#331 规则：一条门禁记录在合入时还值多少', () => {
  const full = FULL_GATE
  const clear = { ok: true, reasonCode: '', message: '', needsFullRun: false, fullCommand: '', unreviewed: false, reasons: [] }
  const owes = (verdict, code, message) => {
    assert.deepEqual([verdict.ok, verdict.needsFullRun, verdict.reasonCode], [false, true, code])
    assert.match(verdict.message, message)
  }
  const refuses = (verdict, code, message) => {
    assert.deepEqual([verdict.ok, verdict.needsFullRun, verdict.fullCommand, verdict.reasonCode], [false, false, '', code])
    assert.match(verdict.message, message)
  }
  assert.deepEqual(judge(full), clear)
  assert.deepEqual(judge({ ...full, scope: undefined, baseDrift: undefined }), clear, '旧记录')
  owes(judge(null), 'gate_missing', /缺少提交 SHA/)
  owes(judge({ ...full, headSha: TIP }), 'gate_sha_mismatch', /不一致/)
  owes(judge({ ...full, baseDrift: { baseTipSha: HEAD_SHA } }), 'gate_base_moved', /基准分支 main 已从 bbbbbbbb 变为 cccccccc/)
  owes(judge({ ...full, scope: 'affected' }), 'gate_not_full', /受影响/)
  owes(judge({ ...full, scope: 'partial' }), 'gate_not_full', /不是全量/)
  owes(judge({ ...full, scope: 'something-new' }), 'gate_not_full', /不是全量/)
  owes(judge({ ...full, executed: false }), 'gate_missing', /未实际执行/)
  assert.equal(judge({ ...full, scope: 'affected' }).fullCommand, 'npm test')

  const bound = { ...full, testCommandDigest: testCommandDigest(' npm test ') }
  assert.deepEqual(judge(bound), clear)
  owes(judge(bound, { testCommand: 'npm run ci' }), 'test_command_changed', /testCommand 已变更/)
  assert.equal(judge(bound, { testCommand: 'npm run ci' }).fullCommand, 'npm run ci')
  const unset = { testCommand: '' }
  for (const gate of [bound, full, { ...full, scope: 'affected' }, { executed: false, testCommandDigest: 'ran' }]) {
    refuses(judge(gate, unset), 'test_command_cleared', /testCommand 已变更.*恢复 testCommand/)
  }
  assert.deepEqual(judge({ executed: false, exitCode: 0, summary: 'Skipped' }, unset), clear, '一直没配测试命令')
  assert.deepEqual(judge(null, unset), clear)
  for (const gate of [full, bound, { ...full, scope: 'affected' }, null]) {
    refuses(judge(gate, { testCommand: PREVIEWS[0] }), 'test_command_not_full', /不能作为全量门禁/)
  }

  const red = { ...bound, exitCode: 7 }
  refuses(judge(red), 'gate_failed', /exitCode=7/)
  refuses(judge(red, unset), 'gate_failed', /exitCode=7/)
  owes(judge(red, { testCommand: 'npm run ci' }), 'test_command_changed', /已变更/)
  owes(judge({ ...red, headSha: TIP }), 'gate_sha_mismatch', /不一致/)

  const picked = { command: 'c', files: 2, total: 9, base: TIP }
  const affected = stampGateScope({ ...full, summary: 'x'.repeat(900) }, { command: 'npm test', selection: picked })
  assert.equal(affected.scope, 'affected')
  assert.ok(affected.summary.length <= 600)
  assert.match(affected.summary, /affected tests 2\/9, full run before merge$/)
  assert.match(affectedGateNote(affected), /2\/9 个文件/)
  assert.equal(affectedGateNote(full), '')
  // #367 牵连面大的改动只跑了一部分渲染测试：范围仍是 affected，说明里写清楚跑了多少。
  const wide = stampGateScope(full, { command: 'npm test', selection: { ...picked, strategy: 'wide', tiers: { render: { files: 1, total: 5 } }, smoke: 2 } })
  assert.deepEqual([wide.scope, wide.selection], ['affected', { files: 2, total: 9, base: TIP, strategy: 'wide', tiers: { render: { files: 1, total: 5 } }, smoke: 2 }])
  assert.match(affectedGateNote(wide), /（2\/9 个文件，渲染 1\/5，含冒烟 2。改动牵连面大，渲染测试只跑了关系最近的一部分），合入前内核会对合并后的结果跑全量测试/)
  owes(judge(wide), 'gate_not_full', /受影响/)
  const merged = { ...full, stage: 'merge', preReview: preReviewGate(affected) }
  assert.deepEqual(preReviewGate(merged), preReviewGate(affected), '再跑一次全量，仍保留审查前的事实')
  assert.equal(preReviewGate(bound, 'other').testCommandDigest, bound.testCommandDigest)
  assert.equal(preReviewGate(full, 'ran').testCommandDigest, 'ran', '没记命令的记录，记下替换它的那次命令')
  assert.deepEqual(preReviewGate(null, 'ran'), { executed: false, testCommandDigest: 'ran' })
  assert.equal(preReviewGate(null), null)
  assert.equal(lastMergeMark([{ kind: 'merge.queued' }, { event: 'x' }, { kind: 'merge.gate' }, { kind: 'run.failed' }]).kind, 'merge.gate')
})

test('#331 规则：哪些命令不可能是全量测试', () => {
  const nonFull = [
    ...PREVIEWS,
    'npm run test:affected', 'npm run-script test:affected', 'pnpm test:affected', 'yarn run test:affected --base main',
    'npm --prefix app run --silent "test:affected"', "npm run 'test:aff'ected -- --all", 'CI=1 npm run test:affected',
    'npm run test:affected:ci', 'node ./scripts/test-affected.mjs', '"/opt/node 22/bin/node" "/w t/scripts/test-affected.mjs" --base main',
    'node scripts\\test-affected.mjs', 'node scripts/test-affected.mjs --help',
    'npm test -- --json', 'npm test -- --list', 'npm test -- --list=true', 'npx jest --listTests', 'pytest --collect-only',
    'npm test -- --help', 'npm test -- --version', 'npm test -- -h',
    'npm run lint && npm run test:affected -- --json', 'npm run test:affected;npm test', '(npm test -- --list)', 'npm ci\nnpm run test:affected',
    'sh -c "npm run test:affected -- --json"', "bash -lc 'cd app && npm test -- --list'",
  ]
  const canBeFull = [
    '', 'npm test', 'npm run test', 'npm run test:unit', 'npm run test:render', 'npm run --silent ci', 'pnpm -r test', 'make test',
    'node scripts/run-tests.mjs', 'node scripts/run-tests.mjs --suite unit', 'node --test --test-reporter=tap', FULL_V2,
    'node --version && npm test', 'npm ci && npm test', 'pytest -v', 'go test ./... -json', 'cargo test --message-format=json',
    'npx jest --coverage --coverageReporters=json-summary --outputFile=out.json', 'npx vitest run --reporter=json',
    'npm test -- --test-name-pattern "prints --json and --list"', 'npm test # not npm run test:affected -- --json',
    'npm run test:affected-areas-docs', 'node scripts/listing.mjs --listen 0',
  ]
  for (const command of nonFull) assert.equal(isNonFullTestCommand(command), true, command)
  for (const command of canBeFull) assert.equal(isNonFullTestCommand(command), false, command)

  const ran = { executed: true, exitCode: 0, summary: 'ok' }
  for (const command of nonFull) assert.equal(stampGateScope(ran, { command }).scope, 'partial', command)
  assert.equal(stampGateScope(ran, { command: 'npm test' }).scope, 'full')
  assert.equal(stampGateScope({ ...ran, exitCode: 1 }, { command: 'npm test' }).scope, 'full', '失败的全量也是全量')
  assert.deepEqual(stampGateScope(ran, { command: 'npm test', selection: { reason: 'r' } }), { ...ran, scope: 'full', selection: { reason: 'r' } })
  assert.equal(stampGateScope(ran, { command: PREVIEWS[0], selection: { reason: 'r' } }).scope, 'partial', '选不出子集也不能把预览命令算成全量')
  assert.equal(stampGateScope(ran).scope, 'partial', '说不出跑了哪条命令')
  assert.equal(stampGateScope({ ...ran, executed: false }, { command: 'npm test' }).scope, 'partial')
  assert.equal(stampGateScope({ ...ran, exitCode: null }, { command: 'npm test' }).scope, 'partial')
})

test('#331 本仓真实的预览入口退出码都是 0，结果不会记成全量', async () => {
  const cwd = fileURLToPath(new URL('..', import.meta.url))
  const gates = await Promise.all(PREVIEWS.slice(0, 3).map(command => runDeterministicTestGate({ command, cwd, timeoutMs: 60_000 })))
  for (const [n, gate] of gates.entries()) {
    assert.deepEqual([gate.executed, gate.exitCode], [true, 0], PREVIEWS[n])
    const stamped = { ...stampGateScope(gate, { command: PREVIEWS[n] }), headSha: HEAD_SHA, testCommandDigest: testCommandDigest(PREVIEWS[n]) }
    assert.equal(stamped.scope, 'partial', PREVIEWS[n])
    assert.equal(judge(stamped, { testCommand: PREVIEWS[n] }).reasonCode, 'test_command_not_full')
    assert.equal(judge(stamped).needsFullRun, true, '改回全量命令后仍要补跑')
  }
})

test('#331 规则：审查和人工确认的取舍', () => {
  const user = { caller: 'user' }
  const code = (over, gate = FULL_GATE) => judge(gate, over).reasonCode
  const rework = { review: { verdict: 'CHANGES_REQUESTED' }, reviewSha: '' }
  assert.equal(code({ clean: false }), 'worktree_dirty')
  assert.equal(code({ reviewSha: TIP }), 'review_outdated')
  assert.equal(code({ headSha: '' }), 'worktree_unreadable')
  assert.equal(code({ review: { verdict: 'APPROVED', stale: true } }), 'review_stale')
  assert.equal(code({ review: { verdict: 'CHANGES_REQUESTED' }, reviewSha: TIP }), 'review_sha_mismatch')
  assert.equal(code({ ...user, reviewSha: TIP, unreviewedConfirmSha: HEAD_SHA }), 'review_outdated', '已批准但提交变了：重新审查，不走未审确认')

  // Only the user, only for the commit they confirmed.
  for (const gate of [FULL_GATE, { ...FULL_GATE, scope: 'affected' }]) {
    assert.equal(code(rework, gate), 'review_missing')
    assert.equal(code({ ...rework, unreviewedConfirmSha: HEAD_SHA }, gate), 'review_missing')
    assert.equal(code({ ...rework, ...user, autoMerged: true, autoMergeAfterReview: true, unreviewedConfirmSha: HEAD_SHA }, gate), 'review_missing')
    assert.equal(code({ ...rework, ...user, unreviewedConfirmSha: TIP }, gate), 'review_missing')
    const confirmed = judge(gate, { ...rework, ...user, unreviewedConfirmSha: HEAD_SHA })
    assert.equal(confirmed.unreviewed, true)
    assert.equal(confirmed.ok || confirmed.needsFullRun, true)
  }

  assert.equal(code({ uiConfirmPending: true }), 'ui_confirm_pending')
  assert.equal(code({ ...user, uiConfirmPending: true }), '', '用户自己点合入即确认 UI')
  assert.equal(code({ ...user, uiConfirmPending: true, autoMerged: true, autoMergeAfterReview: true }), 'ui_confirm_pending')
  assert.equal(code({ deployPending: true }), 'deploy_pending')
  assert.equal(code({ autoMerged: true }), 'auto_merge_off')
  assert.equal(code({ autoMerged: true, autoMergeAfterReview: true }), '')
  const waiting = judge({ ...FULL_GATE, scope: 'affected' }, { uiConfirmPending: true })
  assert.deepEqual([waiting.needsFullRun, waiting.fullCommand], [false, ''], '等人确认时不先跑全量')
})

test('#331 快照与合入守卫同一口径：就绪的卡守卫一定放行，守卫拒绝的卡一定写明原因', () => {
  const digest = testCommandDigest('npm test')
  const gates = [
    null,
    { executed: false, exitCode: 0, summary: 'Skipped' },
    ...['full', 'affected', 'partial', undefined].flatMap(scope => [
      { ...FULL_GATE, scope, testCommandDigest: digest },
      { ...FULL_GATE, scope },
      { ...FULL_GATE, scope, testCommandDigest: digest, exitCode: 1 },
      { ...FULL_GATE, scope, testCommandDigest: digest, headSha: TIP },
      { ...FULL_GATE, scope, testCommandDigest: digest, baseDrift: { baseTipSha: HEAD_SHA } },
    ]),
  ]
  const commands = ['npm test', 'npm run ci', '', ...PREVIEWS]
  const reviews = [APPROVED, { ...APPROVED, reviewSha: TIP }, { review: { verdict: 'APPROVED', stale: true }, reviewSha: HEAD_SHA },
    { review: { verdict: 'CHANGES_REQUESTED' }, reviewSha: '' }, { review: null, reviewSha: '' }]
  const seen = { ready: 0, refused: 0, reasons: new Set() }
  for (const testGate of gates) for (const testCommand of commands) for (const reviewed of reviews) {
    for (const clean of [true, false]) for (const deploy of [false, true]) {
      const project = { id: 'p', mode: 'repo', testCommand, requireHumanForDeploy: true }
      const todo = { id: 't', title: 'x', kind: deploy ? 'deploy' : 'code', phase: 'review', worktreePath: '/w', branchName: 'b', testGate, ...reviewed }
      const { deliveryState } = buildDeliverySnapshot({
        todo, project, liveBinding: { headSha: HEAD_SHA, clean, dirtyFiles: [] }, baseDrift: { baseTipSha: TIP },
      })
      const verdict = mergeEligibility({
        gate: testGate, testCommand, headSha: HEAD_SHA, clean, baseTip: TIP, ...reviewed, deployPending: deploy, caller: 'user',
      })
      const label = JSON.stringify({ testGate, testCommand, reviewed, clean, deploy, deliveryState })
      const passes = verdict.ok || verdict.needsFullRun
      if (deliveryState.readyToMerge) assert.ok(passes, label)
      if (!passes) assert.equal(deliveryState.readyToMerge, false, label)
      assert.equal(deliveryState.readyToMerge, deliveryState.blockingReasons.length === 0, label)
      // Judged without the function under test.
      const debt = Boolean(testGate?.executed)
      if (deliveryState.readyToMerge) {
        assert.ok(reviewed === APPROVED && clean && !deploy, label)
        assert.ok(testCommand ? !testCommand.includes('affected') && testGate?.executed && testGate.exitCode === 0 : !debt, label)
        assert.notEqual(testCommand === 'npm run ci' && Boolean(testGate?.testCommandDigest), true, label)
      }
      seen[deliveryState.readyToMerge ? 'ready' : 'refused'] += 1
      for (const { code } of verdict.reasons) seen.reasons.add(code)
    }
  }
  assert.ok(seen.ready >= 10 && seen.refused >= 1000, JSON.stringify([seen.ready, seen.refused]))
  for (const code of seen.reasons) assert.ok(code in SNAPSHOT_BLOCKERS, `${code} 没有对应的快照原因`)
})
