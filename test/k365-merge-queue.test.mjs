// @tier integration @area merge
// #365 合入队列：同一主仓库一次只合一张；先算出合并提交，对它跑全量，再把这个提交原样快进落仓。
// 夹具见 helpers/merge-kernel.mjs。ctl.runs() 里的 `full <sha>` 是全量当时所在工作树的 HEAD。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inspectBaseBranchDrift } from '../src/core/git-engine.mjs'
import { createMergeQueue } from '../src/core/merge-queue.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { clickMerge, git, head, setup } from './helpers/merge-kernel.mjs'

const subjects = repo => git(repo, 'log', '--first-parent', '--format=%s', 'main').split('\n').reverse().slice(1)
const caught = promise => promise.then(() => null, err => err)
const place = (env, id) => env.todo(id).progress || ''
const candidatesLeft = env => readdirSync(env.worktreesRoot).filter(name => name.startsWith('merge-'))
const lastFull = env => env.ctl.runs().filter(line => line.startsWith('full ')).at(-1)

test('#365 同仓排队：先来先合，位置写在进展里；排队的卡一起测带上前一张改动的合并结果，测的就是落仓的提交', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const [a, b, c] = [await env.approved('card-a'), await env.approved('card-b'), await env.approved('card-c')]
  const [shaA, shaB, shaC] = [a, b, c].map(card => head(card.worktreePath))

  ctl.set('full.hold')
  const mergingA = env.o.mergeBuild({ todoId: a.id })
  await ctl.fullStarted(1)
  assert.match(place(env, a.id), /^合入队列第 1 位：正在对 .{8} 跑全量测试/)

  const queuedB = await env.o.dispatchMerge({ todoId: b.id }, { waitMs: 60_000, waitForGate: false })
  assert.equal(queuedB.mergePending, true)
  assert.match(queuedB.note, /已进入合入队列第 2 位（共 2 张）/)
  await clickMerge(env, c.id) // the user's click is answered while the card waits
  assert.equal(place(env, b.id), `合入队列第 2 位（共 3 张），等待 #${a.number}，轮到后自动合入`)
  assert.equal(place(env, c.id), `合入队列第 3 位（共 3 张），等待 #${a.number}、#${b.number}，轮到后自动合入`)
  assert.ok(env.events.some(e => e.type === 'core.todo.progress' && e.data.todoId === c.id && /第 3 位/.test(e.data.progress)))
  assert.deepEqual([env.todo(b.id).phase, env.todo(c.id).phase], ['review', 'review'])
  const again = await caught(env.o.mergeBuild({ todoId: b.id }))
  assert.deepEqual([again.status, again.mergeInFlight], [409, true])
  assert.match(again.message, /已在合入队列第 2 位/)
  assert.equal(ctl.fullRuns(), 1, '排队的卡不跑测试')

  ctl.clear('full.hold')
  await mergingA
  for (const { id } of [b, c]) await env.phase(id, 'done')
  assert.deepEqual(subjects(repo), [`feat(#${a.number}): card-a`, `feat(#${b.number}): card-b`, `feat(#${c.number}): card-c`])
  assert.equal(head(repo, 'main~2^2'), shaA)
  assert.equal(head(repo, 'main~1^2'), shaB)
  assert.equal(head(repo, 'main^2'), shaC)
  // A had nothing to combine with. B and C ran once, together, on the commit main now points to (#367).
  assert.deepEqual(ctl.runs().filter(line => line.startsWith('full ')), [`full ${shaA}`, `full ${head(repo)}`])
  const { testGate, mergeCommitSha } = env.todo(c.id)
  assert.equal(testGate.headSha, shaC)
  const { train, ...tested } = testGate.merge
  assert.deepEqual(tested, { sha: head(repo), tree: head(repo, 'main^{tree}'), baseSha: head(repo, 'main~2') })
  assert.deepEqual(train.map(({ number, headSha, sha }) => [number, headSha, sha]), [[b.number, shaB, head(repo, 'main~1')], [c.number, shaC, head(repo)]])
  assert.equal(mergeCommitSha, head(repo))
  assert.deepEqual([a, b, c].map(({ id }) => place(env, id)), ['', '', ''])
  assert.deepEqual(candidatesLeft(env), [], '合并结果的临时工作树用完即删')
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1)
})

test('#365 首次失败保留队位原地重跑：第二次通过照常合入，如实记下首次失败；仍失败才出队并让下一张上', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const [a, b, c] = [await env.approved('card-a'), await env.approved('card-b'), await env.approved('card-c')]
  const totals = '[run-tests] 共 337 个文件（渲染 337），3126 项测试，失败 1，跳过 6，用时 329.0 秒'
  const reason = '[run-tests]   test/tabs.test.mjs:615:12 :: tabs stay put | failures=1: 390-zh-light [memories]: occluded header buttons'
  const says = `${'ok 1 - noise\n'.repeat(400)}not ok 2 - tabs stay put\n${totals}\n[run-tests] 失败详情（1 条）：\n${reason}\n`
  ctl.set('full.says', says)
  ctl.set('full.hold')
  ctl.set('full.fails', 1)
  const mergingA = env.o.mergeBuild({ todoId: a.id })
  await ctl.fullStarted(1)
  for (const { id } of [b, c]) await env.o.dispatchMerge({ todoId: id }, { waitForGate: false })
  // Let the first run end while the second one is held again.
  ctl.clear('full.hold')
  await waitUntil(() => env.todo(a.id).timeline.some(e => /首次未通过.*保留队位并原地重跑 1 次/.test(e.event)), { label: 'first failure noted' })
  await mergingA
  const doneA = env.todo(a.id)
  assert.equal(doneA.phase, 'done')
  assert.equal(doneA.testGate.exitCode, 0)
  // #396 The record keeps what the first run said, up to the reason at its end; the rest is about the second run.
  const { firstFailure } = doneA.testGate
  assert.equal(firstFailure.exitCode, 9)
  assert.equal(firstFailure.outputTail, says.slice(-3000))
  assert.ok(firstFailure.summary.endsWith(` | 失败用例 1 条：tabs stay put | ${totals}`), firstFailure.summary)
  assert.deepEqual([doneA.testGate.outputTail, doneA.testGate.failures, doneA.testGate.failureCount], ['', [], 0])
  assert.match(doneA.testGate.summary, /首次未通过，原地重跑后通过/)
  assert.equal(env.triggers(a.id).includes('gate_failed'), false, '重跑通过的卡不作为失败唤醒')
  assert.equal(doneA.failedCount || 0, 0)
  for (const { id } of [b, c]) await env.phase(id, 'done')
  assert.deepEqual(subjects(repo).map(s => s.slice(-6)), ['card-a', 'card-b', 'card-c'], '首次失败没有让 A 掉到队尾')

  const [d, e] = [await env.approved('card-d'), await env.approved('card-e')]
  const before = ctl.fullRuns()
  const base = head(repo)
  ctl.clear('full.says')
  ctl.set('full.hold')
  ctl.set('full.fails', 2)
  const mergingD = caught(env.o.mergeBuild({ todoId: d.id }))
  await ctl.fullStarted(before + 1)
  await env.o.dispatchMerge({ todoId: e.id }, { waitForGate: false })
  ctl.clear('full.hold')
  assert.match((await mergingD).message, /测试门禁未通过（exitCode=9）/)
  const failed = env.todo(d.id)
  assert.equal(failed.phase, 'failed')
  assert.match(failed.lastError, /已原地重跑 1 次仍未通过。首次：/)
  assert.equal(failed.lastError, failed.testGate.summary)
  assert.ok(failed.lastError.length <= 600)
  assert.deepEqual(Object.keys(failed.testGate.firstFailure), ['exitCode', 'summary'], '没有输出就不留空字段')
  assert.equal(failed.progress || '', '')
  assert.deepEqual(env.triggers(d.id).filter(x => x === 'gate_failed'), ['gate_failed'])
  await env.phase(e.id, 'done')
  assert.equal(ctl.fullRuns(), before + 3)
  assert.equal(head(repo, 'main^'), base)
})

test('#365 外部推进主分支：不掉队、不重审，对新的合并结果再跑一次；文件没变就不重跑', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const { id, worktreePath } = await env.approved('card-a')
  const sha = head(worktreePath)
  ctl.set('full.hold')
  const merging = env.o.mergeBuild({ todoId: id })
  await ctl.fullStarted(1)
  const outside = env.commit(repo, 'outside.txt')
  ctl.clear('full.hold')
  await merging
  const done = env.todo(id)
  assert.equal(done.phase, 'done')
  assert.deepEqual(ctl.runs().filter(line => line.startsWith('full ')), [`full ${sha}`, `full ${head(repo)}`])
  assert.deepEqual([head(repo, 'main^'), head(repo, 'main^2')], [outside, sha])
  assert.equal(done.reviewSha, sha, '分支提交没动，审查结论原样有效')
  assert.equal(done.timeline.filter(e => /独立审查通过/.test(e.event)).length, 1)
  assert.ok(done.timeline.some(e => e.kind === 'merge.gate' && /基准分支 main 已从 .{8} 变为 .{8}/.test(e.event)))

  const b = await env.approved('card-b')
  const before = ctl.fullRuns()
  ctl.set('full.hold')
  const mergingB = env.o.mergeBuild({ todoId: b.id })
  await ctl.fullStarted(before + 1)
  git(repo, 'commit', '--allow-empty', '-m', 'nothing changed')
  ctl.clear('full.hold')
  await mergingB
  assert.equal(env.todo(b.id).phase, 'done')
  assert.equal(ctl.fullRuns(), before + 1, '合并后的文件与测过的完全相同')
})

test('#365 测试通过后、落仓前主分支被人推进：Git 拒绝快进，重建合并结果重测后再合入', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const { id, worktreePath } = await env.approved('card-a')
  // Landing checks out the base branch first; the hook slips one commit in right there, once.
  const hook = join(repo, '.git', 'hooks', 'post-checkout')
  mkdirSync(join(repo, '.git', 'hooks'), { recursive: true })
  writeFileSync(join(repo, '.git', 'race'), '')
  writeFileSync(hook, `#!/bin/sh
[ "$(pwd -P)" = "$(cd '${repo}' && pwd -P)" ] && [ -f .git/race ] || exit 0
rm .git/race && echo raced > raced.txt && git add raced.txt && git commit -q -m raced
`)
  chmodSync(hook, 0o755)
  await env.o.mergeBuild({ todoId: id })
  assert.equal(existsSync(join(repo, '.git', 'race')), false)
  assert.equal(env.todo(id).phase, 'done')
  assert.equal(git(repo, 'log', '-1', '--format=%s', 'main^'), 'raced')
  assert.equal(head(repo, 'main^2'), head(repo, env.todo(id).reviewSha))
  assert.equal(ctl.fullRuns(), 2)
  assert.equal(lastFull(env), `full ${head(repo)}`, '落仓的就是第二次测过的提交')
  assert.equal(existsSync(worktreePath), false)
})

test('#365 真冲突在跑测试之前就报出来，主分支不动', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const { id } = await env.approved('card-a')
  const base = env.commit(repo, 'card-a.txt', 'somebody else\n')
  const err = await caught(env.o.mergeBuild({ todoId: id }))
  assert.match(err.message, /^合并分支 .* 到 main 失败（conflict）: [\s\S]*CONFLICT .*card-a\.txt/)
  assert.equal(env.todo(id).phase, 'failed')
  assert.deepEqual(env.triggers(id).filter(x => x === 'merge_failed'), ['merge_failed'])
  assert.equal(ctl.fullRuns(), 0)
  assert.equal(head(repo), base)
  assert.equal(git(repo, 'status', '--porcelain'), '')
})

test('#365 重启后按原来的顺序接着合：跑到一半的、手动排队的、自动排队的都不丢，提交说明和验收结果也在', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const [a, b, c, d] = [await env.approved('card-a'), await env.approved('card-b'), await env.approved('card-c'), await env.build('card-d')]
  ctl.set('full.hold')
  const running = caught(env.o.mergeBuild({ todoId: a.id, caller: 'user' }))
  await ctl.fullStarted(1)
  const waitingB = caught(env.o.mergeBuild({ todoId: b.id, commitMessage: 'land card-b', acceptanceResults: [{ text: '可用', passed: true }] }))
  await waitUntil(() => env.marks(b.id).at(-1) === 'merge.queued', { label: 'B queued' })
  env.set({ autoMergeAfterReview: true })
  // C is approved again, so its auto-merge draws a place behind B. The unreviewed D was let in by the user.
  await env.review(c.id)
  await waitUntil(() => env.marks(c.id).at(-1) === 'merge.queued', { label: 'C queued' })
  const waitingD = caught(env.o.mergeBuild({ todoId: d.id, caller: 'user', confirmUnreviewed: true }))
  await waitUntil(() => env.marks(d.id).at(-1) === 'merge.queued', { label: 'D queued' })
  assert.match(place(env, d.id), /第 4 位/)
  const abandoned = join(env.worktreesRoot, 'merge-td-gone')
  git(repo, 'worktree', 'add', '--detach', abandoned, 'main')
  writeFileSync(join(abandoned, 'half-done.txt'), 'x')

  await env.restart()
  for (const waiting of [running, waitingB, waitingD]) assert.ok((await waiting) instanceof Error)
  await ctl.fullStarted(2)
  assert.equal(env.todo(a.id).phase, 'merging')
  for (const [card, rank] of [[b, 2], [c, 3]]) assert.match(place(env, card.id), new RegExp(`第 ${rank} 位：与 #${a.number} 同一趟合入列车`))
  assert.equal(place(env, d.id), '')
  assert.equal(existsSync(abandoned), false, '上个内核留下的合并结果工作树已清掉')
  ctl.clear('full.hold')
  for (const { id } of [a, b, c]) await env.phase(id, 'done')
  assert.deepEqual(subjects(repo), [`feat(#${a.number}): card-a`, 'land card-b', `feat(#${c.number}): card-c`])
  assert.deepEqual(env.todo(b.id).acceptance, [{ text: '可用', passed: true }])
  assert.equal(env.todo(a.id).reviewSha, head(repo, 'main~2^2'))
  assert.equal(env.triggers(a.id).filter(x => x === 'merged').length, 1)
  // The user's consent to an unreviewed commit is not carried over a restart.
  assert.equal(env.todo(d.id).phase, 'review')
  assert.equal(env.marks(d.id).at(-1), 'merge.stopped')
  assert.ok(env.wakes(d.id).some(([, text]) => /被内核重启打断.*请重新合入/.test(text)))
})

test('#365 排队期间被停止或退回返工的卡撤出队列，重启也不再合入；后面的卡补位', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const cards = [await env.approved('card-a'), await env.approved('card-b'), await env.approved('card-c'), await env.approved('card-d')]
  const [a, b, c, d] = cards
  ctl.set('full.hold')
  const mergingA = env.o.mergeBuild({ todoId: a.id })
  await ctl.fullStarted(1)
  const waiting = []
  for (const { id } of [b, c, d]) {
    waiting.push(caught(env.o.mergeBuild({ todoId: id })))
    await waitUntil(() => env.marks(id).at(-1) === 'merge.queued', { label: 'queued' })
  }
  await env.o.cancelBuild({ todoId: b.id })
  const stopped = await waiting[0]
  assert.equal(stopped.mergeCancelled, true)
  assert.equal(env.marks(b.id).at(-1), 'merge.stopped')
  assert.equal(place(env, b.id), '')
  assert.match(place(env, c.id), /第 2 位（共 3 张）/)
  await env.o.requestChanges({ todoId: c.id, note: '再改改' })
  await waitUntil(() => env.todo(c.id).phase === 'review', { label: 'C reworked', timeoutMs: 20_000 })
  ctl.clear('full.hold')
  await mergingA
  await env.phase(d.id, 'done')
  assert.equal((await waiting[1]).leftQueue, true)
  assert.equal(await waiting[2], null)
  assert.deepEqual(subjects(repo).map(s => s.slice(-6)), ['card-a', 'card-d'])
  await env.restart()
  await env.core.startupRecovery
  assert.deepEqual([env.todo(b.id).phase, env.todo(c.id).phase], ['review', 'review'])
  assert.deepEqual(subjects(repo).length, 2)
})

test('#365 安全红线：批准后分支多一行业务代码、或只是把 main 合进来，都不能直接合入；排队中途偷加也一样', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  const cases = [
    ['pure-merge', () => {}],
    ['sneaked', cwd => {
      writeFileSync(join(cwd, 'sneaked.txt'), 'one more line of business code\n')
      git(cwd, 'add', '-A')
      git(cwd, 'commit', '--amend', '--no-edit')
    }],
  ]
  for (const [name, tamper] of cases) {
    const card = await env.approved(`card-${name}`)
    env.commit(repo, `main-${name}.txt`)
    git(card.worktreePath, 'merge', '--no-ff', '-m', 'sync main', 'main')
    tamper(card.worktreePath)
    const base = head(repo)
    const before = ctl.runs()
    for (const input of [{}, { autoMerged: true }, { force: true, confirmUnreviewed: true }, { caller: 'user', confirmUnreviewed: true }]) {
      assert.match((await caught(env.o.mergeBuild({ todoId: card.id, ...input }))).message, /审查/, `${name} ${JSON.stringify(input)}`)
    }
    assert.deepEqual([head(repo), env.todo(card.id).phase], [base, 'review'], name)
    assert.deepEqual(ctl.runs(), before, name)
  }

  const [a, b, u] = [await env.approved('card-a'), await env.approved('card-b'), await env.build('card-u')]
  const before = ctl.fullRuns()
  ctl.set('full.hold')
  const mergingA = env.o.mergeBuild({ todoId: a.id })
  await ctl.fullStarted(before + 1)
  const waitingB = caught(env.o.mergeBuild({ todoId: b.id }))
  await waitUntil(() => env.marks(b.id).at(-1) === 'merge.queued', { label: 'B queued' })
  assert.match((await caught(env.o.mergeBuild({ todoId: u.id }))).message, /尚未通过独立审查/, '没审过的卡当场被拒，不占队位')
  assert.deepEqual(env.marks(u.id), [])
  const waitingU = caught(env.o.mergeBuild({ todoId: u.id, caller: 'user', confirmUnreviewed: true }))
  await waitUntil(() => env.marks(u.id).at(-1) === 'merge.queued', { label: 'U queued' })
  env.commit(b.worktreePath, 'late.txt')
  env.commit(u.worktreePath, 'late.txt')
  ctl.clear('full.hold')
  await mergingA
  const landed = head(repo)
  assert.match((await waitingB).message, /审查/)
  assert.match((await waitingU).message, /再次确认/, '用户确认的是排队时那个提交')
  assert.equal(head(repo), landed)
  assert.equal(ctl.fullRuns(), before + 1, '被拒的提交不跑全量')
  assert.deepEqual([env.marks(b.id).at(-1), env.marks(u.id).at(-1)], ['merge.stopped', 'merge.stopped'])
})

const CHANGELOG = '# 变更日志\n\n## [Unreleased]\n\n### Fixed\n\n- **#1 旧条目**　说明\n'
const withEntry = (text, entry) => text.replace('### Fixed\n\n', `### Fixed\n\n${entry}\n`)

test('#365 CHANGELOG 两边各自加条目：自动并成两条、本卡在前，记录在案，合并结果照样过全量；改同一条仍算冲突', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo } = env
  env.commit(repo, 'CHANGELOG.md', CHANGELOG)
  const [a, b, c] = [await env.build('card-a'), await env.build('card-b'), await env.build('card-c')]
  env.commit(a.worktreePath, 'CHANGELOG.md', withEntry(CHANGELOG, '- **#10 甲**　甲的说明'))
  env.commit(b.worktreePath, 'CHANGELOG.md', withEntry(CHANGELOG, '- **#11 乙**　乙的说明'))
  env.commit(c.worktreePath, 'CHANGELOG.md', withEntry(CHANGELOG.replace('　说明', '　改写了旧条目'), '- **#12 丙**　丙的说明'))
  for (const { id } of [a, b, c]) {
    await env.review(id)
    await env.phase(id, 'review')
  }
  await env.o.mergeBuild({ todoId: a.id })
  const preview = id => inspectBaseBranchDrift({ repoPath: repo, worktreePath: env.todo(id).worktreePath })
  assert.equal((await preview(b.id)).mergeable, true, '预检与合入同一口径')
  assert.deepEqual((await preview(c.id)).conflictFiles, ['CHANGELOG.md'])
  await env.o.mergeBuild({ todoId: b.id })
  assert.equal(
    readFileSync(join(repo, 'CHANGELOG.md'), 'utf8'),
    withEntry(CHANGELOG, '- **#11 乙**　乙的说明\n- **#10 甲**　甲的说明'),
  )
  assert.equal(lastFull(env), `full ${head(repo)}`)
  assert.match(git(repo, 'log', '-1', '--format=%B'), /CHANGELOG\.md 两侧各自新增的条目已自动合并（本分支 1 条在前，main 1 条在后）/)
  assert.ok(env.todo(b.id).timeline.some(e => /CHANGELOG\.md 两侧各自新增的条目已自动合并/.test(e.event)))

  const base = head(repo)
  const runs = ctl.fullRuns()
  assert.match((await caught(env.o.mergeBuild({ todoId: c.id }))).message, /CONFLICT .*CHANGELOG\.md/)
  assert.equal(env.todo(c.id).phase, 'failed')
  assert.deepEqual([head(repo), ctl.fullRuns()], [base, runs])
})

test('#365 合并结果的工作树用得上本卡自己装的依赖', async t => {
  const env = await setup(t, { autoMerge: false })
  const { repo } = env
  env.commit(repo, '.gitignore', 'node_modules/\n')
  env.set({ testCommand: `"${process.execPath}" full.cjs && test -f node_modules/fresh/index.js && test -f app/node_modules/shared/index.js` })
  mkdirSync(join(repo, 'app', 'node_modules', 'shared'), { recursive: true })
  writeFileSync(join(repo, 'app', 'node_modules', 'shared', 'index.js'), '')
  env.commit(join(repo, 'app'), 'main.js')
  const { id, worktreePath } = await env.build('card-a')
  mkdirSync(join(worktreePath, 'node_modules', 'fresh'), { recursive: true })
  writeFileSync(join(worktreePath, 'node_modules', 'fresh', 'index.js'), '')
  await env.review(id)
  await env.phase(id, 'review')
  env.commit(repo, 'outside.txt')
  await env.o.mergeBuild({ todoId: id })
  assert.equal(env.todo(id).phase, 'done')
  assert.equal(lastFull(env), `full ${head(repo)}`)
  assert.equal(existsSync(join(repo, 'app', 'node_modules', 'shared', 'index.js')), true)
})

test('#365 队列规则：按取号时间排，正在合的不被插队；一张失败不影响下一张；轮到时已不想合的直接出队', async () => {
  const shown = new Map()
  const queue = createMergeQueue({ publish: (id, text) => shown.set(id, text) })
  const order = []
  const finish = {}
  const join = (todoId, queuedAt, extra = {}) => queue.join({
    repoKey: extra.repoKey || '/r', todoId, number: todoId.slice(1), queuedAt,
    turn: () => new Promise((resolve, reject) => {
      order.push(todoId)
      finish[todoId] = err => (err ? reject(err) : resolve(todoId))
    }),
    ...extra,
  })
  const first = join('t1', 50)
  assert.deepEqual(order, ['t1'], '空队列里的第一张当场开始，不等下一个微任务')
  const late = join('t4', 40)
  const early = caught(join('t2', 10))
  let wanted = true
  const middle = caught(join('t3', 20, { wanted: () => wanted }))
  const elsewhere = join('t9', 1, { repoKey: '/other' })
  assert.deepEqual(order, ['t1', 't9'], '不同仓库互不等待')
  assert.throws(() => join('t2', 5), /already in line/)
  assert.deepEqual(['t1', 't2', 't3', 't4'].map(id => queue.find(id).position), [1, 2, 3, 4])
  assert.match(shown.get('t4'), /第 4 位（共 4 张），等待 #1、#2、#3/)
  assert.equal(queue.leave('t1'), false, '正在合的不能撤号')

  finish.t1()
  assert.equal(await first, 't1')
  assert.deepEqual([queue.find('t1'), queue.find('t2').running, shown.get('t1')], [null, true, ''])
  wanted = false
  finish.t2(new Error('boom'))
  assert.equal((await early).message, 'boom')
  assert.equal((await middle).leftQueue, true)
  assert.deepEqual(order, ['t1', 't9', 't2', 't4'])
  finish.t4()
  finish.t9()
  assert.deepEqual(await Promise.all([late, elsewhere]), ['t4', 't9'])
  assert.deepEqual([queue.isBusy('/r'), queue.isBusy('/other')], [false, false])
})
