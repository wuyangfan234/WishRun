// @tier integration @area merge cards
// #444 How many Git processes the hot paths start. Real repositories and real Git: Node publishes every child process it
// creates on the `child_process` diagnostics channel, so nothing is stubbed and the fixture's own execFileSync calls are
// not counted.
import assert from 'node:assert/strict'
import diagnostics from 'node:diagnostics_channel'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCardViews } from '../src/core/card-views.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import { captureWorktreeSnapshot, createShortLivedCache, inspectBaseBranchDrift, readWorktreeState } from '../src/core/git-engine.mjs'
import { git, head, setup } from './helpers/merge-kernel.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

// The Git commands `fn` starts, and how many of them ran at the same time.
async function gitRuns(fn) {
  const children = []
  let live = 0
  let peak = 0
  const onSpawn = ({ process: child }) => {
    children.push(child)
    peak = Math.max(peak, ++live)
    child.once('exit', () => { live -= 1 })
  }
  diagnostics.subscribe('child_process', onSpawn)
  let value
  try { value = await fn() } finally { diagnostics.unsubscribe('child_process', onSpawn) }
  const commands = children.filter(c => c.spawnfile === 'git').map(c => c.spawnargs.slice(3).join(' '))
  return { value, commands, peak, derived: commands.filter(c => !c.startsWith('rev-parse ')) }
}

function commit(cwd, name, content = `${name}\n`) {
  writeFileSync(join(cwd, name), content)
  git(cwd, 'add', name)
  git(cwd, 'commit', '-m', name)
  return head(cwd)
}

// main is two commits past the recorded base and the card one commit: the card has diverged. Both sides changed shared.txt.
// The clock stands still, so a slow machine cannot run out the 3 seconds a drift is kept.
function divergedCard(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { root } = tempDir(t, 'ic-k444-')
  const repo = join(root, 'repo')
  const wt = join(root, 'wt')
  mkdirSync(repo)
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Example Tester')
  git(repo, 'config', 'user.email', 'tester@example.org')
  const baseSha = commit(repo, 'shared.txt', 'start\n')
  git(repo, 'worktree', 'add', '-b', 'card', wt)
  const middle = commit(repo, 'main-1.txt')
  commit(repo, 'shared.txt', 'main\n')
  commit(wt, 'shared.txt', 'card\n')
  const drift = (extra = {}) => inspectBaseBranchDrift({ repoPath: repo, worktreePath: wt, baseBranch: 'main', baseSha, ...extra })
  // Take one object away until the returned function is called.
  const hide = sha => {
    const file = join(repo, '.git', 'objects', sha.slice(0, 2), sha.slice(2))
    renameSync(file, `${file}.hidden`)
    return () => renameSync(`${file}.hidden`, file)
  }
  return { repo, wt, baseSha, middle, drift, hide }
}

test('#444 readWorktreeState 不再查分支名，剩下 3 条只读 git 同时跑', async t => {
  const { wt } = divergedCard(t)
  writeFileSync(join(wt, 'draft.txt'), 'x')
  const { value, commands, peak } = await gitRuns(() => readWorktreeState(wt, 'main'))
  assert.deepEqual(value, { exists: true, headSha: head(wt), clean: false, dirtyFiles: ['draft.txt'], commitsAhead: 1 })
  assert.deepEqual(commands.sort(), ['rev-list --count main..HEAD', 'rev-parse HEAD', 'status --porcelain'])
  assert.equal(peak, 3)
  assert.equal('branch' in await readWorktreeState(''), false)
})

test('#444 captureWorktreeSnapshot 的 4 条只读 git 同时跑，差异内容不变', async t => {
  const { repo, wt, baseSha, drift } = divergedCard(t)
  writeFileSync(join(wt, 'draft.txt'), 'x\n')
  await drift() // what is left are the three rev-parse of the drift, the four reads and the final status
  const { value, commands, peak } = await gitRuns(() => captureWorktreeSnapshot({ repoPath: repo, worktreePath: wt, baseBranch: 'main', baseSha }))
  assert.equal(commands.length, 8)
  assert.equal(peak, 4)
  assert.equal(value.headSha, head(wt))
  assert.equal(value.clean, false)
  assert.deepEqual(value.diffs.map(d => [d.path, d.status, d.additions, d.deletions]), [['shared.txt', 'M', 1, 1], ['draft.txt', 'A', 2, 0]])
  assert.match(value.diffs[0].hunk, /-start\n\+card/)
})

test('#444 漂移：提交未变时 3 秒内重复读只剩 3 条 rev-parse，并发 3 次只算一轮', async t => {
  const { drift } = divergedCard(t)
  const first = await gitRuns(() => Promise.all([drift(), drift(), drift()]))
  assert.equal(first.derived.length, 5, first.derived.join('\n'))
  assert.equal(new Set(first.derived).size, 5)
  const [a, b, c] = first.value
  assert.deepEqual([a.status, a.ahead, a.behind, a.baseAdvanced, a.mergeable, a.conflictFiles], ['diverged', 1, 2, 2, false, ['shared.txt']])
  assert.deepEqual(b, a)
  assert.deepEqual(c, a)

  // Nobody can change what the next reader gets.
  const unchanged = structuredClone(a)
  a.status = 'changed'
  a.conflictFiles.push('changed')
  const again = await gitRuns(() => drift())
  assert.deepEqual(again.value, unchanged)
  assert.equal(again.commands.length, 3)
  assert.equal(again.derived.length, 0)
  assert.equal(again.peak, 3)

  const withoutCheck = await drift({ checkConflict: false })
  assert.deepEqual([withoutCheck.mergeable, withoutCheck.conflictFiles], [null, []])
  assert.match((await drift({ baseBranch: 'refs/heads/main' })).notice, /基准分支 refs\/heads\/main 已前进 2 提交/)
})

test('#444 漂移：任一侧有新提交或换了基线，立即得到新结果', async t => {
  const { repo, wt, drift } = divergedCard(t)
  const counts = d => [d.status, d.ahead, d.behind, d.baseAdvanced]
  assert.deepEqual(counts(await drift()), ['diverged', 1, 2, 2])
  const headSha = commit(wt, 'card-2.txt')
  const moved = await drift()
  assert.equal(moved.headSha, headSha)
  assert.deepEqual(counts(moved), ['diverged', 2, 2, 2])
  const baseTipSha = commit(repo, 'main-3.txt')
  const advanced = await drift()
  assert.equal(advanced.baseTipSha, baseTipSha)
  assert.deepEqual(counts(advanced), ['diverged', 2, 3, 3])
  assert.deepEqual(counts(await drift({ baseSha: head(repo, 'main~1') })), ['diverged', 2, 3, 1])
})

test('#444 漂移：满 3 秒重新计算', async t => {
  const { drift } = divergedCard(t)
  await drift()
  t.mock.timers.tick(2999)
  assert.equal((await gitRuns(() => drift())).derived.length, 0)
  t.mock.timers.tick(1)
  assert.equal((await gitRuns(() => drift())).derived.length, 5)
})

test('#444 漂移：git 读不到对象时的兜底值不进缓存，恢复后同参数立即得到正确结果', async t => {
  const { repo, middle, drift, hide } = divergedCard(t)
  // A commit in the middle of main: the three commits still resolve, but the history between them cannot be walked.
  const restoreCommit = hide(middle)
  assert.notEqual((await drift()).behind, 2)
  restoreCommit()
  assert.deepEqual([(await drift()).status, (await drift()).behind], ['diverged', 2])

  // A blob both sides changed: only the conflict check fails.
  commit(repo, 'main-3.txt')
  const restoreBlob = hide(head(repo, 'main:shared.txt'))
  const unknown = await drift()
  assert.deepEqual([unknown.status, unknown.behind, unknown.mergeable], ['diverged', 3, null])
  restoreBlob()
  assert.deepEqual([(await drift()).mergeable, (await drift()).conflictFiles], [false, ['shared.txt']])
  assert.equal((await gitRuns(() => drift())).derived.length, 0)
})

test('#444 短时缓存：并发共用一次计算，失败与不保留的结果不缓存，超过上限先丢最早的', async () => {
  let now = 0
  const runs = []
  const cache = createShortLivedCache({ ttlMs: 3000, max: 200, keep: value => value !== 'partial', now: () => now })
  const read = (key, compute = async () => key) => cache(key, () => { runs.push(key); return compute() })
  const count = key => runs.filter(k => k === key).length

  assert.deepEqual(await Promise.all([read('a'), read('a'), read('a')]), ['a', 'a', 'a'])
  assert.equal(count('a'), 1)

  now = 1000
  const failed = [read('b', async () => { throw new Error('boom') }), read('b')]
  for (const run of failed) await assert.rejects(run, /boom/)
  assert.equal(count('b'), 1)
  assert.equal(await read('b'), 'b')
  assert.equal(await read('c', async () => 'partial'), 'partial')
  assert.equal(await read('c'), 'c')

  // 'a' is renewed after its time is up, which makes 'b' the oldest of the 200 keys. One more key takes its place.
  now = 3000
  await read('a')
  assert.equal(count('a'), 2)
  for (let i = 0; i < 197; i++) await read(`k${i}`)
  await read('b')
  assert.equal(count('b'), 2, 'still there at 200 keys')
  await read('k197')
  await read('a')
  assert.equal(count('a'), 2)
  await read('b')
  assert.equal(count('b'), 3, 'the oldest key went')
})

test('#444 唤醒：话题未开 AUTO 时不为漂移启动 git，开着时提示词照常带漂移', async t => {
  const env = await setup(t, { autoMerge: false })
  const baseSha = head(env.repo)
  const [topic] = env.db.listTopics({ projectId: env.project.id })
  async function ask(title, autopilot) {
    env.db.updateTopic(topic.id, { autopilot })
    const wt = join(env.worktreesRoot, title)
    git(env.repo, 'worktree', 'add', '-b', title, wt, baseSha)
    commit(wt, `${title}.txt`)
    const { id } = env.db.createTodo({
      projectId: env.project.id, topicId: topic.id, title, kind: 'code', worktreePath: wt, branchName: title, baseBranch: 'main', baseSha,
    })
    const { commands } = await gitRuns(() => env.o.askUser({ todoId: id, title: '继续？', options: ['继续'] }))
    const messages = env.db.listTopicMessages(topic.id).messages.filter(m => m.content.includes('自动唤醒 | ask_user') && m.content.includes(title))
    return { commands, messages, wakes: env.db.listWakeLog(10, { todoId: id }).map(w => [w.topicId, w.trigger]) }
  }
  env.commit(env.repo, 'moved.txt')

  const manual = await ask('card-manual', false)
  assert.deepEqual(manual.commands, [])
  assert.deepEqual(manual.messages, [])
  assert.deepEqual(manual.wakes, [[topic.id, 'ask_user']], '唤醒日志照记')

  const auto = await ask('card-auto', true)
  assert.ok(auto.commands.some(c => c.startsWith('merge-tree ')), auto.commands.join('\n'))
  assert.deepEqual(auto.wakes, [[topic.id, 'ask_user']])
  assert.equal(auto.messages.length, 1)
  assert.match(auto.messages[0].content, /基准提示: 基准分支 main 已前进 1 提交/)
})

// The list as it was chosen before #444: every card read whole, then filtered.
function selectFromFullCards(db, { projectId = '', topicId = '', includeCompleted = false, limit = 50 }) {
  const terminal = t => t.phase === 'done' || t.phase === 'closed'
  return db.listTodos({ projectId, includeArchived: false }).filter(t => {
    if (topicId && t.topicId !== topicId) return false
    if (t.phase === 'review' || (includeCompleted && t.phase === 'done')) return true
    if (t.unreviewedMergeAskSha && !terminal(t)) return true
    return t.kind === 'deploy' && db.getProject(t.projectId)?.requireHumanForDeploy !== false && !t.deployApprovedAt && !terminal(t)
  }).slice(0, limit)
}

test('#444 列表模式：窄列先筛，与整卡过滤逐项一致，只整张读取入选的卡', async t => {
  const { root, defer } = tempDir(t, 'ic-k444-')
  const db = openCoreDb({ dataDir: root, workspaceDir: root })
  defer(() => db.close())
  const clock = () => 1_800_000_000_000
  const projects = [true, false].map(requireHumanForDeploy => db.createProject({ name: `p-${requireHumanForDeploy}`, mode: 'workspace', requireHumanForDeploy }))
  const topics = projects.map(p => db.createTopic({ title: p.name, projectId: p.id }))
  const phases = ['todo', 'queued', 'confirm', 'building', 'reviewing', 'merging', 'review', 'failed', 'done', 'closed']
  const place = db.db.prepare('UPDATE todos SET updated_at = ?, created_at = ?, archived = ? WHERE id = ?')
  let n = 0
  for (const phase of phases) {
    for (const kind of ['code', 'deploy']) {
      for (const variant of ['plain', 'asked', 'approved', 'archived']) {
        const p = n % 2
        const { id } = db.createTodo({
          projectId: projects[p].id, topicId: n % 3 ? topics[p].id : '', title: `${phase} ${kind} ${variant}`, phase, kind,
          diffs: [{ path: `f${n}.txt`, status: 'M', additions: 1, deletions: 0, hunk: '+x' }],
          buildChat: [{ role: 'assistant', text: `说明 ${n}`, at: n + 1 }],
        })
        if (variant === 'asked') db.updateTodo(id, { unreviewedMergeAskSha: 'a'.repeat(40) })
        if (variant === 'approved') db.updateTodo(id, { deployApprovedAt: 5 })
        // Several cards share an updated_at, and created_at runs against the insertion order.
        place.run(1_700_000_000_000 + (n * 7) % 10, 1_700_000_000_000 - n, variant === 'archived' ? 1 : 0, id)
        n += 1
      }
    }
  }

  const whole = []
  const kernelDb = {
    ...db,
    getTodo(id) { whole.push(id); return db.getTodo(id) },
    listTodos() { throw new Error('the list must not read every card whole') },
    listTodosPage: query => db.listTodosPage({ ...query, limit: 7 }), // several pages
  }
  const deps = { dataDir: root, clock, readTodoBaseDrift: async () => null }
  const views = createCardViews({ db: kernelDb, ...deps })
  const reference = createCardViews({ db, ...deps })
  const total = db.listTodos({}).length
  for (const query of [
    {}, { includeCompleted: true }, { limit: 5 }, { includeCompleted: true, limit: 9 },
    { projectId: projects[0].id }, { projectId: projects[1].id, includeCompleted: true },
    { topicId: topics[0].id }, { projectId: projects[1].id, topicId: topics[1].id, limit: 3 }, { projectId: 'none' },
  ]) {
    const label = JSON.stringify(query)
    const chosen = selectFromFullCards(db, query)
    const expected = []
    for (const todo of chosen) expected.push(await reference.buildHostDeliverySnapshotForTodo(todo))
    whole.length = 0
    const { snapshots, total: listed } = await views.getDeliverySnapshot(query)
    assert.deepEqual(snapshots, expected, label)
    assert.equal(listed, expected.length, label)
    assert.deepEqual(whole, chosen.map(todo => todo.id), label)
    assert.ok(whole.length < total, label)
    if (query.projectId !== 'none') assert.ok(expected.length > 0, label)
  }
})
