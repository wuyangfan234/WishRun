// @tier integration @area merge
// #367 合入列车：排队的卡共用一次全量，一次快进一起落仓；失败对半拆开找出坏卡；每张卡的合入条件一项不少。
// 真 Git、真 SQLite、真子进程门禁，夹具见 helpers/merge-kernel.mjs。ctl.runs() 里的 `full <sha>` 是全量当时的 HEAD。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildMergeCandidate, mergeWorktreeBranches } from '../src/core/git-engine.mjs'
import { mergeTrainMax } from '../src/core/merge-train.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { git, head, setup } from './helpers/merge-kernel.mjs'

const caught = promise => promise.then(() => null, err => err)
const fulls = env => env.ctl.runs().filter(line => line.startsWith('full ')).map(line => line.slice(5))
const landed = repo => git(repo, 'log', '--first-parent', '--format=%s', 'main').split('\n').reverse().map(s => s.split(': ')[1]).filter(Boolean)
// Every commit main has ever pointed to, oldest first.
const tips = repo => git(repo, 'reflog', 'show', '--format=%H', 'main').split('\n').reverse()
const leftovers = ({ repo, worktreesRoot }) => ({
  worktrees: readdirSync(worktreesRoot).filter(name => name.startsWith('merge-')),
  branches: git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter(name => name !== 'main'),
})

// A card that is being tested, and behind it a queue of approved cards by the given names.
async function queued(t, names, options = {}) {
  const env = await setup(t, { autoMerge: false, ...options })
  const first = await env.approved('first')
  const cards = {}
  for (const name of names) cards[name] = await env.approved(name)
  env.ctl.set('full.hold')
  const merges = { first: caught(env.o.mergeBuild({ todoId: first.id })) }
  await env.ctl.fullStarted(1)
  for (const name of names) {
    merges[name] = caught(env.o.mergeBuild({ todoId: cards[name].id }))
    await waitUntil(() => env.marks(cards[name].id).at(-1) === 'merge.queued', { label: `${name} queued` })
  }
  // Let the first card land and hold the run of whoever comes next.
  const depart = async () => {
    const before = env.ctl.fullRuns()
    env.ctl.clear('full.hold')
    assert.equal(await merges.first, null)
    await env.ctl.fullStarted(before + 1)
  }
  return { ...env, env, first, cards, merges, depart, state: name => env.todo(cards[name].id) }
}

test('#367 三张卡一次全量一起落仓：各有自己的合并提交和门禁记录，主分支只移动一次，移到的就是测过的提交', async t => {
  const run = await queued(t, ['a', 'b', 'c'])
  const { env, repo, ctl, cards, merges, state } = run
  ctl.clear('full.hold')
  for (const merge of Object.values(merges)) assert.equal(await merge, null)

  assert.equal(ctl.fullRuns(), 2, '第一张一次，后面三张合起来一次')
  assert.deepEqual(landed(repo), ['first', 'a', 'b', 'c'])
  assert.equal(fulls(env)[1], head(repo))
  assert.equal(tips(repo).at(-1), head(repo))
  assert.ok(!tips(repo).includes(head(repo, 'main~1')) && !tips(repo).includes(head(repo, 'main~2')), '主分支从未指向没单独测过的中间提交')

  const ids = ['a', 'b', 'c'].map(name => cards[name].id)
  for (const [i, name] of ['a', 'b', 'c'].entries()) {
    const { phase, mergeCommitSha, reviewSha, testGate, progress } = state(name)
    assert.equal(phase, 'done')
    assert.equal(mergeCommitSha, head(repo, `main~${2 - i}`))
    assert.equal(head(repo, `${mergeCommitSha}^2`), reviewSha)
    assert.deepEqual([testGate.scope, testGate.exitCode, testGate.stage, testGate.headSha], ['full', 0, 'merge', reviewSha])
    const { train, ...tested } = testGate.merge
    assert.deepEqual(tested, { sha: head(repo), tree: head(repo, 'main^{tree}'), baseSha: head(repo, 'main~3') })
    assert.deepEqual(train.map(car => car.todoId), ids)
    assert.equal(train[i].sha, mergeCommitSha)
    assert.match(testGate.summary, new RegExp(`合入列车 ${['a', 'b', 'c'].map(x => `#${cards[x].number}`).join('、')} 共用本次全量$`))
    assert.equal(testGate.preReview.scope, 'affected')
    assert.equal(progress || '', '')
    assert.deepEqual(env.triggers(cards[name].id).filter(x => x === 'merged'), ['merged'])
  }
  assert.deepEqual(leftovers(env), { worktrees: [], branches: [] })
})

test('#367 列车里有一张坏卡：对半拆开隔离，好卡照常落仓，坏卡按单卡规则重跑一次后判失败并唤醒，绝不落仓', async t => {
  const run = await queued(t, ['a', 'bad', 'c', 'd'])
  const { env, repo, ctl, cards, merges, state } = run
  ctl.set('full.bad', 'bad.txt')
  ctl.clear('full.hold')
  for (const name of ['first', 'a', 'c', 'd']) assert.equal(await merges[name], null, name)
  assert.match((await merges.bad).message, /测试门禁未通过（exitCode=9）/)

  assert.deepEqual(landed(repo), ['first', 'a', 'c', 'd'])
  assert.equal(existsSync(join(repo, 'bad.txt')), false)
  // first; a+bad+c+d 失败；a+bad 失败；a 通过；bad 失败两次；c+d 通过。逐张合要 6 次。
  assert.equal(ctl.fullRuns(), 7)
  assert.equal(fulls(env).at(-1), head(repo))
  const failed = state('bad')
  assert.deepEqual([failed.phase, failed.testGate.exitCode, failed.testGate.stage], ['failed', 9, 'merge'])
  assert.match(failed.lastError, /已原地重跑 1 次仍未通过/)
  assert.deepEqual(env.triggers(failed.id).filter(x => x === 'gate_failed'), ['gate_failed'])
  assert.equal(failed.testGate.merge.train, undefined, '定责依据是它自己那次，不是整列车的失败')
  for (const name of ['a', 'c', 'd']) {
    const good = state(name)
    assert.deepEqual([good.phase, good.testGate.exitCode, good.failedCount || 0, good.lastError || ''], ['done', 0, 0, ''], name)
    assert.equal(env.triggers(good.id).includes('gate_failed'), false, name)
    assert.ok(good.timeline.some(e => /合入列车.*未通过，拆成两半分别重测，尚不能断定是哪张卡/.test(e.event)), name)
  }
  assert.deepEqual(leftovers(env).worktrees, [])
  assert.ok(cards.bad.worktreePath && existsSync(cards.bad.worktreePath), '坏卡的工作树留着返工')
})

test('#367 各自都通过、放在一起才失败的两张卡：先到的落仓，后到的对着新的主分支测，失败归它', async t => {
  const { env, repo, ctl, merges, state } = await queued(t, ['a', 'b'])
  ctl.set('full.bad', 'a.txt,b.txt')
  ctl.clear('full.hold')
  assert.equal(await merges.a, null)
  assert.match((await merges.b).message, /测试门禁未通过/)
  assert.deepEqual(landed(repo), ['first', 'a'])
  assert.deepEqual([state('a').phase, state('b').phase], ['done', 'failed'])
  assert.equal(ctl.fullRuns(), 5)
  assert.equal(env.triggers(state('a').id).includes('gate_failed'), false)
})

test('#367 不够条件的卡上不了车：审查提交变了、UI 未确认、部署未放行、与前车冲突的都留在原位，轮到时各按自己的规则答复', async t => {
  const run = await queued(t, ['a', 'rival', 'moved', 'page.css', 'ship', 'z'])
  const { env, repo, ctl, cards, merges, depart, state } = run
  env.commit(cards.moved.worktreePath, 'late.txt')
  env.set({ requireUiConfirm: true })
  env.db.updateTodo(cards.ship.id, { kind: 'deploy' })
  // rival 批准之后，a 先占了同一个文件名：两张卡各自干净，放在一起冲突。
  writeFileSync(join(cards.a.worktreePath, 'rival.txt'), 'from a\n')
  git(cards.a.worktreePath, 'add', '-A')
  git(cards.a.worktreePath, 'commit', '--amend', '--no-edit')
  const sha = head(cards.a.worktreePath)
  env.db.updateTodo(cards.a.id, { reviewSha: sha, review: { ...state('a').review, headSha: sha }, testGate: { ...state('a').testGate, headSha: sha } })
  assert.equal(env.todo(cards.a.id).reviewSha, sha)
  // a 的审查提交在排队后换过，旧队位作废，由新请求重新取号。
  const again = caught(env.o.mergeBuild({ todoId: cards.a.id }))
  assert.equal((await merges.a).leftQueue, true)
  await waitUntil(() => env.marks(cards.a.id).at(-1) === 'merge.queued', { label: 'a queued again' })

  await depart()
  // rival 是车头，依次看过后面几张：moved、page.css 和 ship 不合条件，z 上车，a 与 rival 冲突。
  assert.deepEqual(['rival', 'moved', 'page.css', 'ship', 'z', 'a'].map(name => state(name).phase), ['merging', 'review', 'review', 'review', 'merging', 'review'])
  for (const name of ['moved', 'page.css', 'ship', 'a']) assert.equal(env.marks(cards[name].id).includes('merge.gate'), false, `${name} 没上车，不留任何合入痕迹`)
  assert.equal(ctl.fullRuns(), 2)
  ctl.clear('full.hold')
  for (const name of ['rival', 'z']) assert.equal(await merges[name], null, name)
  // 轮到它们自己时，各按单卡的规则答复。
  assert.match((await merges.moved).message, /审查/)
  assert.match((await merges['page.css']).message, /UI/)
  assert.match((await merges.ship).message, /部署/)
  assert.match((await again).message, /CONFLICT .*rival\.txt/)
  assert.deepEqual(landed(repo), ['first', 'rival', 'z'])
  assert.equal(ctl.fullRuns(), 2)
  assert.equal(['late.txt', 'page.css', 'ship.txt'].some(file => existsSync(join(repo, file))), false)
})

test('#367 全量期间乘客被停止或偷加提交：不落仓，其余卡对去掉它之后的合并结果重测；车头被停则乘客回队', async t => {
  const run = await queued(t, ['a', 'b', 'c', 'd'])
  const { env, repo, ctl, cards, merges, depart, state } = run
  await depart()
  assert.deepEqual(['a', 'b', 'c', 'd'].map(name => state(name).phase), ['merging', 'merging', 'merging', 'merging'])
  assert.match(state('c').progress, new RegExp(`第 3 位：与 #${cards.a.number} 同一趟合入列车`))
  assert.equal((await caught(env.o.mergeBuild({ todoId: cards.b.id }))).mergeInFlight, true)

  // 停掉 b：正在跑的全量已经没有意义，当场中止并换车重跑。
  await env.o.cancelBuild({ todoId: cards.b.id })
  assert.equal((await merges.b).mergeCancelled, true)
  await ctl.fullStarted(3)
  assert.deepEqual(['a', 'b', 'c', 'd'].map(name => state(name).phase), ['merging', 'review', 'merging', 'merging'])
  // c 在全量期间多了一个没审过的提交：通过的结果不算数。
  env.commit(cards.c.worktreePath, 'sneaked.txt')
  ctl.clear('full.hold')
  assert.equal(await merges.a, null)
  assert.equal(await merges.d, null)
  assert.match((await merges.c).message, /审查/)
  assert.deepEqual(landed(repo), ['first', 'a', 'd'])
  assert.equal(existsSync(join(repo, 'sneaked.txt')) || existsSync(join(repo, 'c.txt')) || existsSync(join(repo, 'b.txt')), false)
  assert.equal(fulls(env).at(-1), head(repo), '落仓的树就是最后一次测过的树')
  assert.equal(state('b').phase, 'review')
  assert.equal(env.marks(cards.c.id).at(-1), 'merge.stopped')

  const [e, f] = [await env.approved('e'), await env.approved('f')]
  const before = ctl.fullRuns()
  ctl.set('full.hold')
  const mergingE = caught(env.o.mergeBuild({ todoId: e.id }))
  const mergingF = caught(env.o.mergeBuild({ todoId: f.id }))
  await ctl.fullStarted(before + 1)
  assert.deepEqual([env.todo(e.id).phase, env.todo(f.id).phase], ['merging', 'merging'], '同时提出的合入也编进一趟')
  await env.o.cancelBuild({ todoId: e.id })
  assert.equal((await mergingE).mergeCancelled, true)
  ctl.clear('full.hold')
  assert.equal(await mergingF, null)
  assert.deepEqual(landed(repo).slice(3), ['f'])
  assert.deepEqual(leftovers(env).worktrees, [])
})

test('#367 列车途中外部推进主分支：整列对新基线重测后一起落仓；落仓瞬间被抢先也一样', async t => {
  const { env, repo, ctl, merges, depart, state } = await queued(t, ['a', 'b'])
  await depart()
  const outside = env.commit(repo, 'outside.txt')
  // 重测通过之后、快进之前再插一个提交。
  mkdirSync(join(repo, '.git', 'hooks'), { recursive: true })
  const hook = join(repo, '.git', 'hooks', 'post-checkout')
  writeFileSync(join(repo, '.git', 'race'), '')
  writeFileSync(hook, `#!/bin/sh
[ "$(pwd -P)" = "$(cd '${repo}' && pwd -P)" ] && [ -f .git/race ] || exit 0
rm .git/race && echo raced > raced.txt && git add raced.txt && git commit -q -m raced
`)
  chmodSync(hook, 0o755)
  ctl.clear('full.hold')
  for (const name of ['a', 'b']) assert.equal(await merges[name], null, name)
  assert.equal(git(repo, 'log', '-1', '--format=%s', 'main~2'), 'raced')
  assert.equal(head(repo, 'main~3'), outside)
  assert.deepEqual([state('a').mergeCommitSha, state('b').mergeCommitSha], [head(repo, 'main~1'), head(repo)])
  assert.equal(ctl.fullRuns(), 4)
  assert.equal(fulls(env).at(-1), head(repo))
})

test('#367 某张乘客的分支在落仓核对时对不上：整列不动主分支，车头单独重测落仓，问题留给那张卡自己', async t => {
  const { env, repo, ctl, cards, merges, depart, state } = await queued(t, ['a', 'odd', 'c'])
  // 工作树停在审过的提交上，登记分支却指向别处：读工作树看不出来，落仓核对才发现。
  const { worktreePath, branchName } = cards.odd
  git(worktreePath, 'checkout', '-q', '--detach')
  git(repo, 'update-ref', `refs/heads/${branchName}`, head(repo))
  await depart()
  const before = head(repo)
  assert.equal(state('odd').phase, 'merging')
  ctl.clear('full.hold')
  assert.equal(await merges.a, null)
  assert.match((await merges.odd).message, /不一致，拒绝合入/)
  assert.equal(await merges.c, null)
  assert.deepEqual(landed(repo), ['first', 'a', 'c'])
  assert.equal(head(repo, 'main~2'), before)
  assert.equal(state('odd').phase, 'failed')
  assert.equal(fulls(env).at(-1), head(repo))
})

test('#367 列车途中内核重启：没有一张丢失或误合，重启后重新编组，一次全量一起落仓，不留临时分支和工作树', async t => {
  const { env, repo, ctl, cards, depart } = await queued(t, ['a', 'b', 'c'])
  await depart()
  const base = head(repo)
  await env.restart()
  assert.equal(head(repo), base)
  await ctl.fullStarted(3)
  assert.deepEqual(['a', 'b', 'c'].map(name => env.todo(cards[name].id).phase), ['merging', 'merging', 'merging'])
  assert.equal(leftovers(env).worktrees.length, 1, '上个内核的已清掉，只有本次这一个')
  ctl.clear('full.hold')
  for (const name of ['a', 'b', 'c']) await env.phase(cards[name].id, 'done')
  assert.deepEqual(landed(repo), ['first', 'a', 'b', 'c'])
  assert.equal(ctl.fullRuns(), 3)
  for (const name of ['a', 'b', 'c']) assert.equal(env.triggers(cards[name].id).filter(x => x === 'merged').length, 1, name)
  assert.deepEqual(leftovers(env), { worktrees: [], branches: [] })
})

test('#367 自动合入的卡同样编组；上限为 1 时退回逐张合入；每趟不超过上限', async t => {
  const auto = await setup(t)
  auto.ctl.set('full.hold')
  const cards = []
  for (const name of ['p', 'q', 'r', 's', 'u', 'v']) {
    const { id } = await auto.build(name)
    await auto.review(id)
    cards.push(id)
  }
  await auto.ctl.fullStarted(1)
  auto.ctl.clear('full.hold')
  for (const id of cards) await auto.phase(id, 'done')
  assert.deepEqual(landed(auto.repo), ['p', 'q', 'r', 's', 'u', 'v'])
  assert.equal(auto.ctl.fullRuns(), 3, 'p 单独，q r s u 一趟，v 单独')
  assert.equal(auto.todo(cards[1]).testGate.merge.train.length, 4)

  const { ctl, repo, merges, state } = await queued(t, ['a', 'b'], { coreOptions: { mergeTrainLimit: 1 } })
  ctl.clear('full.hold')
  for (const name of ['a', 'b']) assert.equal(await merges[name], null)
  assert.deepEqual([landed(repo), ctl.fullRuns()], [['first', 'a', 'b'], 3])
  assert.equal(state('b').testGate.merge.train, undefined)
})

test('#367 规则：列车长度的取值；多分支落仓要么全部到位要么一个不动，合并提交必须首尾相接', async t => {
  assert.deepEqual([undefined, '', '0', '-2', 'x', '2.5', 1, '3', '999'].map(mergeTrainMax), [4, 4, 4, 4, 4, 4, 1, 3, 16])

  const env = await setup(t, { autoMerge: false })
  const { repo } = env
  const [a, b] = [await env.build('a'), await env.build('b')]
  const base = head(repo)
  const landing = (card, candidate) => ({ worktreePath: card.worktreePath, branchName: card.branchName, candidate, expectedReviewSha: head(card.worktreePath) })
  const candidateOf = (card, onto = null) => buildMergeCandidate({ repoPath: repo, headSha: head(card.worktreePath), branchName: card.branchName, onto })
  const first = await candidateOf(a)
  const second = await candidateOf(b, first)
  assert.deepEqual([second.parentSha, second.baseSha], [first.sha, base])
  const land = landings => mergeWorktreeBranches({ repoPath: repo, landings })
  // 两个都直接建在主分支上：快进到第二个会丢掉第一个。
  assert.match((await caught(land([landing(a, first), landing(b, await candidateOf(b))]))).message, /不在前一张卡的合并提交之上/)
  writeFileSync(join(b.worktreePath, 'dirty.txt'), 'x')
  assert.match((await caught(land([landing(a, first), landing(b, second)]))).message, /未提交改动/)
  assert.equal(head(repo), base, '第二张不合格时第一张也不落仓')
  git(b.worktreePath, 'clean', '-fdq')
  const merged = await land([landing(a, first), landing(b, second)])
  assert.deepEqual(merged.map(m => m.mergeCommitSha), [first.sha, second.sha])
  assert.equal(head(repo), second.sha)
})
