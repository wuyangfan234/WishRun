// @tier integration @area merge
// #239 基准分支前进提示与防假性删除 diff（真实 Git 夹具 + 提示词 + 编排器/MCP 端到端集成测试）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import {
  buildAutomatedWakePrompt,
  buildFollowUpPrompt,
  buildReviewPrompt,
  buildWorkerPrompt,
  captureWorktreeSnapshot,
  compactBaseBranchDrift,
  createCoreEngine,
  ensureWorktree,
  formatBaseBranchDriftNotice,
  formatBaseBranchDriftSummary,
  formatTodoDigest,
  inspectBaseBranchDrift,
  inspectRepo,
  mergeWorktreeBranch,
} from '../src/core/index.mjs'
import { createFileGate, waitUntil } from './helpers/deterministic.mjs'
import { createRuntimeEventForwarder } from './helpers/runtime-event-forwarder.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function commitFiles(cwd, files, message) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(cwd, rel)
    if (content === null) {
      rmSync(full, { force: true })
    } else {
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, content, 'utf8')
    }
  }
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-m', message)
  return git(cwd, 'rev-parse', 'HEAD')
}

function initFixtureRepo(t, prefix = 'ic-k239-') {
  const { root, defer } = tempDir(t, prefix)
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Example Tester')
  git(repo, 'config', 'user.email', 'tester@example.org')
  const c0 = commitFiles(repo, {
    'README.md': '# Demo\nline-1\nline-2\n',
    'src/base.mjs': 'export const base = 1\n',
    'src/old-main-file.mjs': 'export const legacyMain = true\n',
    'src/card-deleted.mjs': 'export const deleteMe = true\n',
    '中文冲突.txt': '初始第一行\n初始第二行\n',
  }, 'init c0')
  return { root, repo, c0, defer }
}

function createMockAdapter(id, handler) {
  const listeners = new Set()
  const sessions = new Map()
  return {
    id,
    models: [{ id: `${id}-default`, harness: `${id}-acp` }],
    onUpdate(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    async createSession({ sessionId, cwd }) {
      sessions.set(sessionId, { sessionId, cwd })
      return { sessionId }
    },
    async prompt(sessionId, text) {
      const ctx = sessions.get(sessionId) || { sessionId, cwd: process.cwd() }
      const reply = await handler({ sessionId, cwd: ctx.cwd, text, id })
      if (reply?.error) throw new Error(reply.error)
      const out = String(reply?.text ?? reply ?? 'ok')
      for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: out })
      return { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 40, isEstimated: false } }
    },
    async cancel() {},
  }
}

async function mcpPost(url, method, params = {}, id = 1) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  assert.equal(res.status, 200)
  return res.json()
}

test('#239 git fixture: 基准持平 (up_to_date) 与仅本卡领先 (ahead) 无多余漂移告警', async t => {
  const { root, repo, c0 } = initFixtureRepo(t)
  const wtDir = join(root, 'worktrees', 'card-ahead')
  const wt = await ensureWorktree({ repoPath: repo, worktreePath: wtDir, branchName: 'infinite-code/k239-ahead', baseBranch: 'main' })
  assert.equal(wt.baseSha, c0)

  const drift0 = await inspectBaseBranchDrift({ repoPath: repo, worktreePath: wtDir, baseBranch: 'main', baseSha: c0 })
  assert.equal(drift0.available, true)
  assert.equal(drift0.status, 'up_to_date')
  assert.equal(drift0.ahead, 0)
  assert.equal(drift0.behind, 0)
  assert.equal(drift0.baseAdvanced, 0)
  assert.equal(drift0.baseRewound, 0)
  assert.equal(drift0.alreadyMerged, false)
  assert.equal(drift0.needsSync, false)
  assert.equal(drift0.mergeable, true)
  assert.equal(drift0.diffBaseSha, c0)
  assert.equal(drift0.diffBaseSource, 'base_sha')
  assert.equal(drift0.notice, '')
  assert.match(drift0.summary, /持平/)

  const b1 = commitFiles(wtDir, { 'src/my-feature.mjs': 'export const feat = 1\n' }, 'feat: add my-feature')
  const drift1 = await inspectBaseBranchDrift({ repoPath: repo, worktreePath: wtDir, baseBranch: 'main', baseSha: c0 })
  assert.equal(drift1.status, 'ahead')
  assert.equal(drift1.ahead, 1)
  assert.equal(drift1.behind, 0)
  assert.equal(drift1.baseAdvanced, 0)
  assert.equal(drift1.needsSync, false)
  assert.equal(drift1.mergeable, true)
  assert.equal(drift1.headSha, b1)
  assert.equal(drift1.diffBaseSha, c0)
  assert.equal(drift1.notice, '')
  assert.match(drift1.summary, /领先基准分支 main 1 提交/)

  const snap = await captureWorktreeSnapshot({ repoPath: repo, worktreePath: wtDir, baseBranch: 'main', baseSha: c0 })
  assert.deepEqual(snap.diffs.map(d => [d.status, d.path]), [['A', 'src/my-feature.mjs']])
  assert.equal(snap.diffStat.diffBaseSha, c0)
  assert.equal(snap.diffStat.baseBehind, 0)
  assert.equal(snap.diffStat.baseAhead, 1)
  assert.equal(snap.diffStat.baseDriftStatus, 'ahead')
})

test('#239 git fixture: main 前进 2 提交且本卡未提交 (behind)，diff 不出现假性删除（有/无 baseSha 均生效）', async t => {
  const { root, repo, c0 } = initFixtureRepo(t)
  const wtDir = join(root, 'worktrees', 'card-behind')
  await ensureWorktree({ repoPath: repo, worktreePath: wtDir, branchName: 'infinite-code/k239-behind', baseBranch: 'main' })

  // Parallel cards land on main: add file, edit README, delete old-main-file
  commitFiles(repo, { 'src/other-card.mjs': 'export const other = 1\n' }, 'other card 1')
  const c2 = commitFiles(repo, {
    'README.md': '# Demo\nline-1-from-main\nline-2\n',
    'src/old-main-file.mjs': null,
  }, 'other card 2')

  // Worker has uncommitted work: adds my-wip.mjs and genuinely deletes card-deleted.mjs
  writeFileSync(join(wtDir, 'src/my-wip.mjs'), 'export const wip = true\n', 'utf8')
  rmSync(join(wtDir, 'src/card-deleted.mjs'))

  // 1. With recorded baseSha
  const snapWithBase = await captureWorktreeSnapshot({ repoPath: repo, worktreePath: wtDir, baseBranch: 'main', baseSha: c0 })
  assert.equal(snapWithBase.baseDrift.status, 'behind')
  assert.equal(snapWithBase.baseDrift.behind, 2)
  assert.equal(snapWithBase.baseDrift.ahead, 0)
  assert.equal(snapWithBase.baseDrift.baseAdvanced, 2)
  assert.equal(snapWithBase.baseDrift.needsSync, true)
  assert.equal(snapWithBase.baseDrift.alreadyMerged, false)
  assert.equal(snapWithBase.baseDrift.mergeable, null)
  assert.equal(snapWithBase.baseDrift.diffBaseSha, c0)
  assert.equal(snapWithBase.baseDrift.diffBaseSource, 'base_sha')
  assert.equal(snapWithBase.baseDrift.baseTipSha, c2)
  assert.match(snapWithBase.baseDrift.notice, /基准分支 main 已前进 2 提交.*落后 2 提交、领先 0 提交.*建议同步\/合并 main/)
  assert.ok(snapWithBase.baseDrift.notice.includes(c0.slice(0, 8)))

  const pathsWithBase = Object.fromEntries(snapWithBase.diffs.map(d => [d.path, d.status]))
  assert.deepEqual(pathsWithBase, {
    'src/card-deleted.mjs': 'D',
    'src/my-wip.mjs': 'A',
  }, 'real deletion & new file kept; main commits never appear as fake deletions/edits/additions')

  // 2. Legacy card WITHOUT baseSha must still use merge-base (C0) and never fake-delete main's files!
  const snapLegacy = await captureWorktreeSnapshot({ repoPath: repo, worktreePath: wtDir, baseBranch: 'main', baseSha: '' })
  assert.equal(snapLegacy.baseDrift.status, 'behind')
  assert.equal(snapLegacy.baseDrift.behind, 2)
  assert.equal(snapLegacy.baseDrift.diffBaseSha, c0)
  assert.equal(snapLegacy.baseDrift.diffBaseSource, 'merge_base')
  assert.deepEqual(Object.fromEntries(snapLegacy.diffs.map(d => [d.path, d.status])), pathsWithBase)

  // Strictly non-mutating: main tip and worktree HEAD did not move
  assert.equal(git(repo, 'rev-parse', 'main'), c2)
  assert.equal(git(wtDir, 'rev-parse', 'HEAD'), c0)
})

test('#239 git fixture: 分叉场景 (diverged) — 无冲突与有冲突 merge-tree 预检 + mergeWorktreeBranch 语义不回归', async t => {
  // 1. Clean diverge (different files)
  {
    const { root, repo, c0 } = initFixtureRepo(t, 'ic-k239-div-clean-')
    const wtDir = join(root, 'worktrees', 'card-clean')
    await ensureWorktree({ repoPath: repo, worktreePath: wtDir, branchName: 'infinite-code/k239-clean', baseBranch: 'main' })

    commitFiles(repo, { 'src/other-1.mjs': 'export const o1 = 1\n' }, 'main +1')
    commitFiles(repo, { 'src/other-2.mjs': 'export const o2 = 2\n' }, 'main +2')
    const b1 = commitFiles(wtDir, { 'src/card-only.mjs': 'export const mine = 1\n' }, 'card commit')

    const snap = await captureWorktreeSnapshot({ repoPath: repo, worktreePath: wtDir, baseBranch: 'main', baseSha: c0 })
    assert.equal(snap.baseDrift.status, 'diverged')
    assert.equal(snap.baseDrift.behind, 2)
    assert.equal(snap.baseDrift.ahead, 1)
    assert.equal(snap.baseDrift.baseAdvanced, 2)
    assert.equal(snap.baseDrift.needsSync, true)
    assert.equal(snap.baseDrift.mergeable, true)
    assert.deepEqual(snap.baseDrift.conflictFiles, [])
    assert.equal(snap.baseDrift.conflictCount, 0)
    assert.match(snap.baseDrift.notice, /基准分支 main 已前进 2 提交.*落后 2 提交、领先 1 提交，预检合并无冲突.*合入时内核会对合并后的结果跑全量测试，无需为此同步 main/)
    assert.deepEqual(snap.diffs.map(d => [d.status, d.path]), [['A', 'src/card-only.mjs']])

    // checkConflict: false skips merge-tree check
    const noCheck = await inspectBaseBranchDrift({ repoPath: repo, worktreePath: wtDir, baseBranch: 'main', baseSha: c0, checkConflict: false })
    assert.equal(noCheck.status, 'diverged')
    assert.equal(noCheck.mergeable, null)
    assert.deepEqual(noCheck.conflictFiles, [])

    // Actual mergeWorktreeBranch still merges cleanly without regression
    const merged = await mergeWorktreeBranch({
      repoPath: repo,
      worktreePath: wtDir,
      branchName: 'infinite-code/k239-clean',
      baseBranch: 'main',
      expectedReviewSha: b1,
    })
    assert.equal(merged.ok, true)
    assert.equal(merged.outcome, 'merged')
    assert.equal(existsSync(join(repo, 'src/other-1.mjs')), true)
    assert.equal(existsSync(join(repo, 'src/other-2.mjs')), true)
    assert.equal(existsSync(join(repo, 'src/card-only.mjs')), true)
  }

  // 2. Conflicting diverge (same lines in README.md + non-ASCII file 中文冲突.txt)
  {
    const { root, repo, c0 } = initFixtureRepo(t, 'ic-k239-div-conflict-')
    const wtDir = join(root, 'worktrees', 'card-conflict')
    await ensureWorktree({ repoPath: repo, worktreePath: wtDir, branchName: 'infinite-code/k239-conflict', baseBranch: 'main' })

    commitFiles(repo, { 'src/unrelated-on-main.mjs': 'export const u = 1\n' }, 'main unrelated')
    commitFiles(repo, {
      'README.md': '# Demo\nMAIN-CONFLICT-LINE\nline-2\n',
      '中文冲突.txt': '主干改了第一行\n初始第二行\n',
    }, 'main competing edit')
    commitFiles(wtDir, {
      'README.md': '# Demo\nCARD-CONFLICT-LINE\nline-2\n',
      '中文冲突.txt': '卡片改了第一行\n初始第二行\n',
    }, 'card competing edit')

    const snap = await captureWorktreeSnapshot({ repoPath: repo, worktreePath: wtDir, baseBranch: 'main', baseSha: c0 })
    assert.equal(snap.baseDrift.status, 'diverged')
    assert.equal(snap.baseDrift.behind, 2)
    assert.equal(snap.baseDrift.ahead, 1)
    assert.equal(snap.baseDrift.mergeable, false)
    assert.equal(snap.baseDrift.conflictCount, 2)
    assert.deepEqual([...snap.baseDrift.conflictFiles].sort(), ['README.md', '中文冲突.txt'])
    assert.match(snap.baseDrift.notice, /预检合并存在冲突：.*README\.md/)
    assert.ok(snap.baseDrift.notice.includes('中文冲突.txt'))
    assert.match(snap.baseDrift.notice, /解决冲突后再过门禁与审查/)

    // Diff must NOT fake-delete src/unrelated-on-main.mjs!
    assert.deepEqual(snap.diffs.map(d => d.path).sort(), ['README.md', '中文冲突.txt'])

    // Real mergeWorktreeBranch still detects conflict and aborts cleanly
    await assert.rejects(
      () => mergeWorktreeBranch({
        repoPath: repo,
        worktreePath: wtDir,
        branchName: 'infinite-code/k239-conflict',
        baseBranch: 'main',
      }),
      err => err.outcome === 'conflict',
    )
    assert.equal((await inspectRepo(repo)).clean, true)
  }
})

test('#239 git fixture: 工作树同步/合并最新 main (synced)、同步后再前进、以及 rebase 场景', async t => {
  const { root, repo, c0 } = initFixtureRepo(t)
  const wtDir = join(root, 'worktrees', 'card-synced')
  await ensureWorktree({ repoPath: repo, worktreePath: wtDir, branchName: 'infinite-code/k239-synced', baseBranch: 'main' })

  commitFiles(wtDir, { 'src/card-work.mjs': 'export const card = 1\n' }, 'card commit')
  commitFiles(repo, { 'src/other-1.mjs': 'export const o1 = 1\n' }, 'main +1')
  const c2 = commitFiles(repo, { 'src/other-2.mjs': 'export const o2 = 2\n' }, 'main +2')

  // Worker merges latest main into worktree branch
  git(wtDir, 'merge', '--no-ff', 'main', '-m', 'merge main into card')

  const snapSynced = await captureWorktreeSnapshot({ repoPath: repo, worktreePath: wtDir, baseBranch: 'main', baseSha: c0 })
  assert.equal(snapSynced.baseDrift.status, 'synced')
  assert.equal(snapSynced.baseDrift.behind, 0)
  assert.equal(snapSynced.baseDrift.ahead, 2)
  assert.equal(snapSynced.baseDrift.baseAdvanced, 2)
  assert.equal(snapSynced.baseDrift.needsSync, false)
  assert.equal(snapSynced.baseDrift.mergeable, true)
  assert.equal(snapSynced.baseDrift.diffBaseSha, c2, 'diff base moves to merge-base C2 so main commits are not counted as card diffs')
  assert.equal(snapSynced.baseDrift.diffBaseSource, 'merge_base')
  assert.equal(snapSynced.baseDrift.notice, '', 'no stale warning once branch is synced')
  assert.match(snapSynced.baseDrift.summary, /已同步/)
  assert.deepEqual(snapSynced.diffs.map(d => [d.status, d.path]), [['A', 'src/card-work.mjs']])

  // Main advances 2 more commits AFTER worker synced to C2
  commitFiles(repo, { 'src/other-3.mjs': 'export const o3 = 3\n' }, 'main +3')
  commitFiles(repo, { 'src/other-4.mjs': 'export const o4 = 4\n' }, 'main +4')

  const snapAfterSyncDrift = await captureWorktreeSnapshot({ repoPath: repo, worktreePath: wtDir, baseBranch: 'main', baseSha: c0 })
  assert.equal(snapAfterSyncDrift.baseDrift.status, 'diverged')
  assert.equal(snapAfterSyncDrift.baseDrift.behind, 2)
  assert.equal(snapAfterSyncDrift.baseDrift.baseAdvanced, 4)
  assert.equal(snapAfterSyncDrift.baseDrift.diffBaseSha, c2)
  assert.equal(snapAfterSyncDrift.baseDrift.diffBaseSource, 'merge_base')
  assert.match(snapAfterSyncDrift.baseDrift.notice, /基准分支 main 已前进 2 提交.*累计前进 4 提交/)
  assert.deepEqual(snapAfterSyncDrift.diffs.map(d => [d.status, d.path]), [['A', 'src/card-work.mjs']])

  // Rebase onto latest main (C4)
  const c4 = git(repo, 'rev-parse', 'main')
  const wtRebase = join(root, 'worktrees', 'card-rebase')
  await ensureWorktree({ repoPath: repo, worktreePath: wtRebase, branchName: 'infinite-code/k239-rebase', baseBranch: 'main' })
  const baseRebase = git(wtRebase, 'rev-parse', 'HEAD')
  assert.equal(baseRebase, c4)
  commitFiles(wtRebase, { 'src/rebased.mjs': 'export const rb = 1\n' }, 'card rebase commit')
  const c5 = commitFiles(repo, { 'src/other-5.mjs': 'export const o5 = 5\n' }, 'main +5')
  git(wtRebase, 'rebase', 'main')

  const snapRebased = await captureWorktreeSnapshot({ repoPath: repo, worktreePath: wtRebase, baseBranch: 'main', baseSha: baseRebase })
  assert.equal(snapRebased.baseDrift.status, 'synced')
  assert.equal(snapRebased.baseDrift.behind, 0)
  assert.equal(snapRebased.baseDrift.ahead, 1)
  assert.equal(snapRebased.baseDrift.baseAdvanced, 1)
  assert.equal(snapRebased.baseDrift.diffBaseSha, c5)
  assert.equal(snapRebased.baseDrift.notice, '')
  assert.deepEqual(snapRebased.diffs.map(d => [d.status, d.path]), [['A', 'src/rebased.mjs']])
})

test('#239 git fixture: 基准分支回退/落后 (base_rewound) 及回退后再分叉，baseSha 保持生效', async t => {
  const { root, repo, c0 } = initFixtureRepo(t)
  commitFiles(repo, { 'src/pre-c1.mjs': 'export const p1 = 1\n' }, 'pre c1')
  const c2 = commitFiles(repo, { 'src/pre-c2.mjs': 'export const p2 = 2\n' }, 'pre c2')

  const wtDir = join(root, 'worktrees', 'card-rewound')
  const wt = await ensureWorktree({ repoPath: repo, worktreePath: wtDir, branchName: 'infinite-code/k239-rewound', baseBranch: 'main' })
  assert.equal(wt.baseSha, c2)
  commitFiles(wtDir, { 'src/card-on-c2.mjs': 'export const c = 2\n' }, 'card on c2')

  // Reset main backwards by 2 commits to C0
  git(repo, 'reset', '--hard', c0)

  const snapRewound = await captureWorktreeSnapshot({ repoPath: repo, worktreePath: wtDir, baseBranch: 'main', baseSha: c2 })
  assert.equal(snapRewound.baseDrift.status, 'base_rewound')
  assert.equal(snapRewound.baseDrift.baseRewound, 2)
  assert.equal(snapRewound.baseDrift.baseAdvanced, 0)
  assert.equal(snapRewound.baseDrift.behind, 0)
  assert.equal(snapRewound.baseDrift.ahead, 3)
  assert.equal(snapRewound.baseDrift.diffBaseSha, c2, 'keeps recorded baseSha so pre-card commits are not pulled into diff')
  assert.equal(snapRewound.baseDrift.diffBaseSource, 'base_sha')
  assert.equal(snapRewound.baseDrift.needsSync, false)
  assert.match(snapRewound.baseDrift.notice, /相对建卡基线.*已回退 2 提交.*领先 3 提交/)
  assert.deepEqual(snapRewound.diffs.map(d => [d.status, d.path]), [['A', 'src/card-on-c2.mjs']])

  // Main commits D1 on top of C0 (both rewound and diverged)
  commitFiles(repo, { 'src/main-alt.mjs': 'export const alt = 1\n' }, 'main alt d1')
  const snapAlt = await captureWorktreeSnapshot({ repoPath: repo, worktreePath: wtDir, baseBranch: 'main', baseSha: c2 })
  assert.equal(snapAlt.baseDrift.status, 'diverged')
  assert.equal(snapAlt.baseDrift.baseRewound, 2)
  assert.equal(snapAlt.baseDrift.baseAdvanced, 1)
  assert.equal(snapAlt.baseDrift.behind, 1)
  assert.equal(snapAlt.baseDrift.ahead, 3)
  assert.equal(snapAlt.baseDrift.diffBaseSha, c2)
  assert.equal(snapAlt.baseDrift.diffBaseSource, 'base_sha')
  assert.match(snapAlt.baseDrift.notice, /已前进 1 提交.*回退 2 提交/)
  assert.deepEqual(snapAlt.diffs.map(d => [d.status, d.path]), [['A', 'src/card-on-c2.mjs']])
})

test('#239 git fixture: 已合并场景 (merged) — --no-ff 合入后 main 再前进与 FF 合入均无假删且不误报建议合并', async t => {
  // 1. --no-ff merge (WishRun standard) + subsequent main commits
  {
    const { root, repo, c0 } = initFixtureRepo(t, 'ic-k239-merged-noff-')
    const wtDir = join(root, 'worktrees', 'card-noff')
    await ensureWorktree({ repoPath: repo, worktreePath: wtDir, branchName: 'infinite-code/k239-noff', baseBranch: 'main' })
    const b1 = commitFiles(wtDir, { 'src/landed.mjs': 'export const landed = 1\n' }, 'card landed')

    git(repo, 'merge', '--no-ff', 'infinite-code/k239-noff', '-m', 'merge card noff')
    commitFiles(repo, { 'src/after-merge.mjs': 'export const later = 2\n' }, 'later main commit')

    for (const baseSha of [c0, '']) {
      const snap = await captureWorktreeSnapshot({ repoPath: repo, worktreePath: wtDir, baseBranch: 'main', baseSha })
      assert.equal(snap.baseDrift.status, 'merged', `baseSha=${baseSha || '(empty)'}`)
      assert.equal(snap.baseDrift.alreadyMerged, true)
      assert.equal(snap.baseDrift.ahead, 0)
      assert.equal(snap.baseDrift.behind, 2)
      assert.equal(snap.baseDrift.needsSync, false)
      assert.equal(snap.baseDrift.diffBaseSha, b1)
      assert.match(snap.baseDrift.notice, /已合入基准分支 main.*此后又前进 2 提交/)
      assert.deepEqual(snap.diffs, [], 'already-merged branch has 0 unmerged diffs and zero fake deletions')
    }
  }

  // 2. Fast-forward merge into main
  {
    const { root, repo, c0 } = initFixtureRepo(t, 'ic-k239-merged-ff-')
    const wtDir = join(root, 'worktrees', 'card-ff')
    await ensureWorktree({ repoPath: repo, worktreePath: wtDir, branchName: 'infinite-code/k239-ff', baseBranch: 'main' })
    const b1 = commitFiles(wtDir, { 'src/landed-ff.mjs': 'export const ff = 1\n' }, 'card ff')
    git(repo, 'merge', '--ff-only', 'infinite-code/k239-ff')

    const snap = await captureWorktreeSnapshot({ repoPath: repo, worktreePath: wtDir, baseBranch: 'main', baseSha: c0 })
    assert.equal(snap.baseDrift.status, 'merged')
    assert.equal(snap.baseDrift.alreadyMerged, true)
    assert.equal(snap.baseDrift.ahead, 0)
    assert.equal(snap.baseDrift.behind, 0)
    assert.equal(snap.baseDrift.baseAdvanced, 1)
    assert.equal(snap.baseDrift.needsSync, false)
    assert.equal(snap.baseDrift.diffBaseSha, b1)
    assert.match(snap.baseDrift.notice, /指向同一提交.*无未合入提交/)
    assert.deepEqual(snap.diffs, [])
  }
})

test('#239 git fixture: ensureWorktree 复用/已有分支取 merge-base 而非前进后的 main，且拒绝非法 ref 注入', async t => {
  const { root, repo, c0 } = initFixtureRepo(t)
  const wtDir = join(root, 'worktrees', 'card-reuse')
  const first = await ensureWorktree({ repoPath: repo, worktreePath: wtDir, branchName: 'infinite-code/k239-reuse', baseBranch: 'main' })
  assert.equal(first.baseSha, c0)
  commitFiles(wtDir, { 'src/mine.mjs': 'export const m = 1\n' }, 'mine')

  // Advance main while worktree already exists
  const c2 = commitFiles(repo, { 'src/other.mjs': 'export const o = 1\n' }, 'main advance')

  // Reusing existing worktree returns merge-base C0 (not moved main C2)
  const reused = await ensureWorktree({ repoPath: repo, worktreePath: wtDir, branchName: 'infinite-code/k239-reuse', baseBranch: 'main' })
  assert.equal(reused.reused, true)
  assert.equal(reused.baseSha, c0)
  assert.equal(reused.baseTipSha, c2)

  // Recreating worktree for an existing branch also resolves merge-base C0
  git(repo, 'worktree', 'remove', '--force', wtDir)
  const reattached = await ensureWorktree({ repoPath: repo, worktreePath: wtDir, branchName: 'infinite-code/k239-reuse', baseBranch: 'main' })
  assert.equal(reattached.reused, false)
  assert.equal(reattached.baseSha, c0)
  assert.equal(reattached.baseTipSha, c2)

  // Safety: missing worktree & option-like baseBranch fail closed without creating files
  const missing = await inspectBaseBranchDrift({ worktreePath: join(root, 'does-not-exist'), baseBranch: 'main' })
  assert.equal(missing.available, false)
  assert.equal(missing.status, 'unavailable')
  assert.equal(compactBaseBranchDrift(missing), null)
  assert.equal(formatBaseBranchDriftNotice(missing), '')
  assert.equal(formatBaseBranchDriftSummary(missing), '')

  const evilOut = join(root, 'evil-injected.txt')
  const badRef = await inspectBaseBranchDrift({
    repoPath: repo,
    worktreePath: wtDir,
    baseBranch: `--output=${evilOut}`,
    baseSha: c0,
  })
  assert.equal(existsSync(evilOut), false)
  assert.equal(badRef.baseTipSha, '')
  assert.equal(badRef.diffBaseSha, c0)

  // Real rev-parse option injection (`--glob=refs/heads/main*`) must be rejected before invoking git rev-parse
  const optRef = await inspectBaseBranchDrift({
    repoPath: repo,
    worktreePath: wtDir,
    baseBranch: '--glob=refs/heads/main*',
    baseSha: c0,
  })
  assert.equal(optRef.baseTipSha, '', '--glob=refs/heads/main* must not be interpreted as a rev-parse option')
  assert.equal(optRef.diffBaseSha, c0)
})

test('#239 提示词与摘要：构建/续跑/审查/唤醒正确透出基准漂移提示，workspace 模式不泄漏 Git 措辞', () => {
  const repoProject = { id: 'p-1', name: 'demo', displayName: '示例仓', mode: 'repo', repoPath: '/repo', defaultBranch: 'main' }
  const wsProject = { id: 'p-2', name: 'ws', displayName: '文件夹', mode: 'workspace', repoPath: '/ws' }
  const todo = {
    id: 'td-239',
    number: 239,
    title: '基准漂移',
    kind: 'code',
    phase: 'review',
    worktreePath: '/wt/239',
    branchName: 'infinite-code/p-1-239',
    baseBranch: 'main',
    baseSha: '1111222233334444555566667777888899990000',
  }
  const drift = {
    available: true,
    baseBranch: 'main',
    recordedBaseSha: todo.baseSha,
    baseTipSha: 'aaaaaabbbbbbccccccddddddeeeeeeffffff0000',
    headSha: '9999888877776666555544443333222211110000',
    mergeBaseSha: todo.baseSha,
    diffBaseSha: todo.baseSha,
    diffBaseSource: 'base_sha',
    ahead: 1,
    behind: 2,
    baseAdvanced: 2,
    baseRewound: 0,
    alreadyMerged: false,
    status: 'diverged',
    needsSync: true,
    mergeable: false,
    conflictFiles: ['README.md'],
    conflictCount: 1,
  }
  drift.notice = formatBaseBranchDriftNotice(drift)
  drift.summary = formatBaseBranchDriftSummary(drift)
  assert.match(drift.notice, /基准分支 main 已前进 2 提交.*预检合并存在冲突：README\.md/)

  // 1. Worker prompt
  const wp = buildWorkerPrompt({ todo, project: repoProject, baseDrift: drift })
  assert.match(wp, /基线提交: 111122223333/)
  assert.match(wp, /基准分支状态提示: 基准分支 main 已前进 2 提交/)
  assert.match(wp, /git diff --stat 111122223333\.\.\.HEAD/)
  assert.match(wp, /勿直接执行 `git diff --stat main HEAD`/)
  assert.match(wp, /内核不会自动替你合并或推送/)

  const wpClean = buildWorkerPrompt({ todo, project: repoProject, baseDrift: { ...drift, status: 'up_to_date', behind: 0, notice: '' } })
  assert.doesNotMatch(wpClean, /基准分支状态提示:/)

  const wpWs = buildWorkerPrompt({ todo: { ...todo, worktreePath: '', branchName: '', baseSha: '' }, project: wsProject, baseDrift: drift })
  assert.doesNotMatch(wpWs, /基准分支状态提示|三点 diff|git diff/)

  // 2. Follow-up prompt
  const fp = buildFollowUpPrompt({ todo, project: repoProject, note: '请修复', baseDrift: drift })
  assert.match(fp, /### 基准分支状态提示\n基准分支 main 已前进 2 提交/)
  const fpWs = buildFollowUpPrompt({ todo, project: wsProject, note: '请修复', baseDrift: drift })
  assert.doesNotMatch(fpWs, /基准分支状态提示/)

  // 3. Review prompt
  const rp = buildReviewPrompt({ todo, project: repoProject, headSha: drift.headSha, diffSummary: 'A src/a.mjs (+1/-0)', baseDrift: drift })
  assert.match(rp, /对比基线: 111122223333（基准分支: main；只读核对请用 `git diff --name-status 111122223333\.\.\.HEAD`/)
  assert.match(rp, /基准分支状态提示: 基准分支 main 已前进 2 提交/)

  // 4. Digest & automated wake (with deduplication when detail equals drift.notice)
  const digest = formatTodoDigest(todo, repoProject, { agentName: '主程', baseDrift: drift })
  assert.match(digest, /分支: infinite-code\/p-1-239 \(基准: main @ 111122223333\)/)
  assert.match(digest, /基准提示: 基准分支 main 已前进 2 提交/)

  const wake = buildAutomatedWakePrompt({ trigger: 'build_completed', todo, project: repoProject, detail: drift.notice, baseDrift: drift })
  assert.equal(wake.split(drift.notice).length - 1, 1, 'drift notice deduplicated against identical detail')
})

test('#239 端到端集成：派工 -> 构建期间 main 前进 -> 门禁启动 -> 门禁期间 main 再前进 -> 交付/get_todo_diff/get_todo_detail/审查/返工/续聊/合入全链路验证', async t => {
  const { root, repo, c0, defer } = initFixtureRepo(t, 'ic-k239-e2e-')
  const dataDir = join(root, 'data')
  const gateDir = join(root, 'gate-sync')
  mkdirSync(gateDir, { recursive: true })
  const gateFile = createFileGate(gateDir, 'test-gate')
  const gateCmd = gateFile.nodeWaitCommand({ exitCode: 0 })

  let engine = null
  let runtime = null
  let bridge = null
  const events = createRuntimeEventForwarder(() => engine)
  const emittedEvents = []
  const capturedPrompts = { chief: [], builder: [], reviewer: [] }
  let buildRound = 0
  let reviewRound = 0

  // Use tempDir's LIFO defer so bridge/engine/runtime always close BEFORE removeTempRoot(root).
  defer(async () => {
    gateFile.release()
    const isIdle = () => !runtime || runtime.listSessions().every(s => !s.is_running)
    await events.drain({ isIdle, maxRounds: 400 }).catch(() => {})
    if (bridge) await bridge.close().catch(() => {})
    if (engine) engine.dispose()
    if (runtime) runtime.close()
  })

  const adapters = new Map([
    ['hermes', createMockAdapter('hermes', async ({ text }) => {
      capturedPrompts.chief.push(text)
      return { text: '总管已收到' }
    })],
    ['codex', createMockAdapter('codex', async ({ cwd, text }) => {
      buildRound += 1
      capturedPrompts.builder.push(text)
      if (buildRound === 1) {
        // Simulate 2 concurrent cards landing on main while this card is building
        commitFiles(repo, { 'src/parallel-1.mjs': 'export const p1 = 1\n' }, 'parallel card 1')
        commitFiles(repo, { 'src/parallel-2.mjs': 'export const p2 = 2\n' }, 'parallel card 2')
        writeFileSync(join(cwd, 'src/my-card.mjs'), 'export const card = 1\n', 'utf8')
        return { text: '完成第一轮开发' }
      }
      writeFileSync(join(cwd, 'src/my-card.mjs'), `export const card = ${buildRound}\n`, 'utf8')
      return { text: `完成第 ${buildRound} 轮修改` }
    })],
    ['claude', createMockAdapter('claude', async ({ text }) => {
      reviewRound += 1
      capturedPrompts.reviewer.push(text)
      if (reviewRound === 1) return { text: '请补一处边界。\nVERDICT: CHANGES_REQUESTED' }
      return { text: '差异准确无假删。\nVERDICT: APPROVED' }
    })],
  ])

  runtime = createSessionRuntime({
    dataDir,
    adapters,
    defaultAgent: 'hermes',
    mcpServerName: 'infinite-code',
    emitPluginEvent: events.emit,
    log: quiet,
  })
  engine = createCoreEngine({
    dataDir,
    workspaceDir: repo,
    runtime,
    adapters,
    defaultHarness: 'hermes-acp',
    emitEvent: (type, payload) => emittedEvents.push({ type, payload }),
    log: quiet,
  })
  await engine.startupRecovery

  bridge = createMcpBridge({
    tools: engine.tools,
    makeRun: identity => ({ identity, signal: new AbortController().signal }),
    serverName: engine.mcpServerName,
    log: quiet,
  })
  await bridge.listen(0)

  const { project } = await engine.dispatchRpc('add-project', {
    name: 'k239-proj',
    repoPath: repo,
    defaultBranch: 'main',
    testCommand: gateCmd,
    ownerAgentId: 'agent-builder',
    reviewerAgentId: 'agent-reviewer',
    autoMergeAfterReview: false,
  })
  const { topic } = await engine.dispatchRpc('create-topic', { title: '漂移联调', projectId: project.id, autopilot: true })
  engine.db.updateTopic(topic.id, { sessionId: 'chief-sess-239' })
  const token = bridge.issueToken({ sessionId: 'chief-sess-239', userId: 1, profile: 'default' })
  const mcpUrl = bridge.urlFor(token)

  const { todo } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '端到端漂移验证卡',
    spec: '新增 src/my-card.mjs',
    kind: 'code',
  })

  // 1. Dispatch build via MCP run_build (main is still at C0 -> initial prompt has baseSha & 3-dot rule, no drift warning)
  const buildCall = await mcpPost(mcpUrl, 'tools/call', { name: 'run_build', arguments: { todo_id: todo.id } }, 1)
  assert.equal(buildCall.result.isError, false)
  const buildData = JSON.parse(buildCall.result.content[0].text)
  assert.equal(buildData.baseDrift.status, 'up_to_date')
  assert.equal(buildData.baseDrift.recordedBaseSha, c0)

  // Wait for test gate to actually start (main already advanced 2 commits during build!)
  await gateFile.waitReady(8000)

  const firstWorkerPrompt = capturedPrompts.builder[0]
  assert.match(firstWorkerPrompt, new RegExp(`基线提交: ${c0.slice(0, 12)}`))
  assert.match(firstWorkerPrompt, /勿直接执行 `git diff --stat main HEAD`/)
  assert.doesNotMatch(firstWorkerPrompt, /基准分支状态提示:/)

  // Gate start event & timeline must already announce the 2-commit advance
  const gateStartedEvt = emittedEvents.find(e => e.type === 'core.todo.gate.started' && e.payload?.todoId === todo.id)
  assert.ok(gateStartedEvt?.payload?.baseDrift)
  assert.equal(gateStartedEvt.payload.baseDrift.behind, 2)
  assert.match(gateStartedEvt.payload.baseDrift.notice, /基准分支 main 已前进 2 提交/)
  assert.ok(engine.db.getTodo(todo.id).timeline.some(e => /开始运行测试门禁.*基准分支 main 已前进 2 提交/.test(e.event)))

  // Advance main a 3rd commit WHILE test gate is running!
  const c3 = commitFiles(repo, { 'src/parallel-3.mjs': 'export const p3 = 3\n' }, 'parallel card 3 during gate')
  gateFile.release()

  // Wait until card parks in `review` and Chief wake finishes
  await waitUntil(() => {
    const tNow = engine.db.getTodo(todo.id)
    const tpNow = engine.db.getTopic(topic.id)
    return tNow?.phase === 'review' && !tpNow?.running && capturedPrompts.chief.some(p => p.includes('build_completed'))
  }, { timeoutMs: 8000, label: 'build_completed parked and chief woken' })

  // Verify build.completed event & Chief wake reflect fresh 3-commit advance
  const buildCompletedEvt = emittedEvents.find(e => e.type === 'core.todo.build.completed' && e.payload?.todo?.id === todo.id)
  assert.equal(buildCompletedEvt?.payload?.baseDrift?.behind, 3)
  const buildWake = capturedPrompts.chief.find(p => p.includes('[infinite-code 自动唤醒 | build_completed]'))
  assert.ok(buildWake, 'Chief received build_completed wake')
  assert.match(buildWake, /基准提示: 基准分支 main 已前进 3 提交/)

  // 2. MCP get_todo_diff: ZERO fake deletions of parallel-1/2/3.mjs, accurate baseDrift!
  const diffCall = await mcpPost(mcpUrl, 'tools/call', { name: 'get_todo_diff', arguments: { todo_id: todo.id } }, 2)
  assert.equal(diffCall.result.isError, false)
  const diffData = JSON.parse(diffCall.result.content[0].text)
  assert.deepEqual(diffData.diffs.map(d => [d.status, d.path]), [['A', 'src/my-card.mjs']])
  assert.equal(diffData.diffStat.diffBaseSha, c0)
  assert.equal(diffData.diffStat.baseBehind, 3)
  assert.equal(diffData.baseDrift.status, 'diverged')
  assert.equal(diffData.baseDrift.behind, 3)
  assert.equal(diffData.baseDrift.ahead, 1)
  assert.equal(diffData.baseDrift.mergeable, true)
  assert.match(diffData.baseDrift.notice, /基准分支 main 已前进 3 提交/)

  // 3. MCP get_todo_detail: live baseDrift + gate-time baseDrift + timeline
  const detailCall = await mcpPost(mcpUrl, 'tools/call', { name: 'get_todo_detail', arguments: { todo_id: todo.id } }, 3)
  assert.equal(detailCall.result.isError, false)
  const detailData = JSON.parse(detailCall.result.content[0].text)
  assert.equal(detailData.todo.baseDrift.behind, 3)
  assert.equal(detailData.todo.testGate.baseDrift.behind, 2)

  // 4. MCP run_review: reviewer prompt has accurate diffSummary (no fake deletions) + 对比基线 + 基准分支状态提示
  const revCall1 = await mcpPost(mcpUrl, 'tools/call', { name: 'run_review', arguments: { todo_id: todo.id } }, 4)
  assert.equal(revCall1.result.isError, false)
  const revData1 = JSON.parse(revCall1.result.content[0].text)
  assert.equal(revData1.baseDrift.behind, 3)

  await waitUntil(() => {
    const tNow = engine.db.getTodo(todo.id)
    const tpNow = engine.db.getTopic(topic.id)
    return tNow?.phase === 'review' && tNow?.review?.verdict === 'CHANGES_REQUESTED' && !tpNow?.running
      && capturedPrompts.chief.some(p => p.includes('review_changes_requested'))
  }, { timeoutMs: 8000, label: 'first review CHANGES_REQUESTED settled' })

  const revPrompt1 = capturedPrompts.reviewer[0]
  assert.match(revPrompt1, new RegExp(`对比基线: ${c0.slice(0, 12)}`))
  assert.match(revPrompt1, /基准分支状态提示: 基准分支 main 已前进 3 提交/)
  assert.ok(revPrompt1.includes('A src/my-card.mjs'))
  assert.equal(revPrompt1.includes('parallel-1.mjs'), false, 'reviewer diffSummary must not show parallel main files as deleted')
  assert.equal(revPrompt1.includes('parallel-3.mjs'), false)

  const revChangesWake = capturedPrompts.chief.find(p => p.includes('[infinite-code 自动唤醒 | review_changes_requested]'))
  assert.match(revChangesWake, /基准提示: 基准分支 main 已前进 3 提交/)

  // 5. Rework (requestChanges) passes baseDrift notice into builder follow-up prompt!
  await engine.orchestrator.requestChanges({ todoId: todo.id, note: '请补边界', caller: 'chief' })
  await waitUntil(() => engine.db.getTodo(todo.id)?.phase === 'review' && buildRound === 2 && !engine.db.getTopic(topic.id)?.running, {
    timeoutMs: 8000,
    label: 'rework round 2 settled',
  })
  assert.match(capturedPrompts.builder[1], /### 基准分支状态提示\n基准分支 main 已前进 3 提交/)

  // 6. Follow-up via messageTodo also injects baseDrift notice into resumed builder turn!
  await engine.orchestrator.messageTodo({ todoId: todo.id, note: '再核对一下', caller: 'chief' })
  await waitUntil(() => engine.db.getTodo(todo.id)?.phase === 'review' && buildRound === 3 && !engine.db.getTopic(topic.id)?.running, {
    timeoutMs: 8000,
    label: 'messageTodo round 3 settled',
  })
  assert.match(capturedPrompts.builder[2], /### 基准分支状态提示\n基准分支 main 已前进 3 提交/)

  // Never auto-merged! main is still at C3 before explicit merge_build
  assert.equal(git(repo, 'rev-parse', 'main'), c3)

  // 7. Second review APPROVED -> explicit merge_build returns pre-merge baseDrift & lands cleanly!
  await mcpPost(mcpUrl, 'tools/call', { name: 'run_review', arguments: { todo_id: todo.id } }, 5)
  await waitUntil(() => {
    const tNow = engine.db.getTodo(todo.id)
    const tpNow = engine.db.getTopic(topic.id)
    return tNow?.phase === 'review' && tNow?.review?.verdict === 'APPROVED' && !tpNow?.running
      && capturedPrompts.chief.some(p => p.includes('review_approved'))
  }, { timeoutMs: 8000, label: 'second review APPROVED settled' })

  const mergeCall = await mcpPost(mcpUrl, 'tools/call', {
    name: 'merge_build',
    arguments: { todo_id: todo.id, commit_message: 'feat(#1): merge k239 e2e' },
  }, 6)
  assert.equal(mergeCall.result.isError, false)
  const mergeData = JSON.parse(mergeCall.result.content[0].text)
  assert.equal(mergeData.merge.outcome, 'merged')
  assert.equal(mergeData.baseDrift.behind, 3)
  assert.ok(mergeData.todo.timeline.some(e => /合入前基准分支 main 已前进 3 提交/.test(e.event)))
  assert.equal(existsSync(join(repo, 'src/my-card.mjs')), true)
  assert.equal(existsSync(join(repo, 'src/parallel-1.mjs')), true)
  assert.equal(existsSync(join(repo, 'src/parallel-3.mjs')), true)
  assert.match(readFileSync(join(repo, 'src/my-card.mjs'), 'utf8'), /card = 3/)

  // Merged wake must NOT emit a bogus "alreadyMerged" warning
  await waitUntil(() => capturedPrompts.chief.some(p => p.includes('[infinite-code 自动唤醒 | merged]')), {
    timeoutMs: 8000,
    label: 'merged wake delivered',
  })
  const mergedWake = capturedPrompts.chief.find(p => p.includes('[infinite-code 自动唤醒 | merged]'))
  assert.doesNotMatch(mergedWake, /基准提示:/)
  assert.deepEqual(events.failures, [])
})

test('#239 端到端集成：合入冲突与门禁失败时唤醒上下文带出基准前进与冲突文件提示', async t => {
  const { root, repo, c0, defer } = initFixtureRepo(t, 'ic-k239-fail-conflict-')
  const dataDir = join(root, 'data')
  const chiefWakes = []
  let engine = null
  let runtime = null
  let mainEdited = false
  let cardEditSeq = 0
  const events = createRuntimeEventForwarder(() => engine)

  defer(async () => {
    const isIdle = () => !runtime || runtime.listSessions().every(s => !s.is_running)
    await events.drain({ isIdle, maxRounds: 400 }).catch(() => {})
    if (engine) engine.dispose()
    if (runtime) runtime.close()
  })

  const adapters = new Map([
    ['hermes', createMockAdapter('hermes', async ({ text }) => {
      chiefWakes.push(text)
      return { text: '收到' }
    })],
    ['codex', createMockAdapter('codex', async ({ cwd }) => {
      cardEditSeq += 1
      // Advance main with competing README.md edit once while card edits the same line
      if (!mainEdited) {
        mainEdited = true
        commitFiles(repo, { 'README.md': '# Demo\nMAIN-EDIT\nline-2\n' }, 'main edit readme')
      }
      writeFileSync(join(cwd, 'README.md'), `# Demo\nCARD-EDIT-${cardEditSeq}\nline-2\n`, 'utf8')
      return { text: `修改了 README.md (#${cardEditSeq})` }
    })],
    ['claude', createMockAdapter('claude', async () => ({ text: 'ok\nVERDICT: APPROVED' }))],
  ])

  runtime = createSessionRuntime({ dataDir, adapters, defaultAgent: 'hermes', emitPluginEvent: events.emit, log: quiet })
  engine = createCoreEngine({ dataDir, workspaceDir: repo, runtime, adapters, defaultHarness: 'hermes-acp', log: quiet })
  await engine.startupRecovery

  // Case A: Test gate fails while main has a conflicting commit
  const { project: projFail } = await engine.dispatchRpc('add-project', {
    name: 'k239-fail',
    repoPath: repo,
    defaultBranch: 'main',
    testCommand: 'node -e "console.log(\'not ok 1 - boom\'); process.exit(1)"',
    ownerAgentId: 'agent-builder',
    reviewerAgentId: 'agent-reviewer',
  })
  const { topic } = await engine.dispatchRpc('create-topic', { title: '失败与冲突', projectId: projFail.id, autopilot: true })
  const { todo: failTodo } = await engine.orchestrator.createTodo({
    projectId: projFail.id,
    topicId: topic.id,
    title: '门禁失败卡',
    kind: 'code',
  })

  await engine.orchestrator.startBuild({ todoId: failTodo.id })
  await waitUntil(() => engine.db.getTodo(failTodo.id)?.phase === 'failed' && chiefWakes.some(w => w.includes('gate_failed')), {
    timeoutMs: 8000,
    label: 'gate_failed wake delivered',
  })
  const gateFailedWake = chiefWakes.find(w => w.includes('[infinite-code 自动唤醒 | gate_failed]'))
  assert.match(gateFailedWake, /基准提示: 基准分支 main 已前进 1 提交.*预检合并存在冲突：README\.md/)

  // Case B: Fresh restart on reused worktree (after gate failed) injects baseDrift notice into build start prompt + timeline!
  const builderPrompts = []
  const origPrompt = adapters.get('codex').prompt
  adapters.get('codex').prompt = async (sid, text) => {
    builderPrompts.push(text)
    return origPrompt(sid, text)
  }
  // Switch testCommand to passing so build succeeds and we can test merge_failed next
  engine.db.updateProject(projFail.id, { testCommand: 'node -e "process.exit(0)"' })
  const restartRes = await engine.orchestrator.startBuild({ todoId: failTodo.id, fresh: true })
  assert.equal(restartRes.baseDrift.status, 'diverged')
  assert.equal(restartRes.baseDrift.mergeable, false)
  assert.deepEqual(restartRes.baseDrift.conflictFiles, ['README.md'])

  await waitUntil(() => engine.db.getTodo(failTodo.id)?.phase === 'review' && !engine.db.getTopic(topic.id)?.running, {
    timeoutMs: 8000,
    label: 'restarted build reaches review',
  })
  assert.match(builderPrompts[0], /基准分支状态提示: 基准分支 main 已前进 1 提交.*预检合并存在冲突：README\.md/)

  // Review approves, then merge_build must fail with conflict and wake Chief with conflict drift notice
  await engine.orchestrator.runIndependentReview({ todoId: failTodo.id, caller: 'chief' })
  await waitUntil(() => engine.db.getTodo(failTodo.id)?.review?.verdict === 'APPROVED' && !engine.db.getTopic(topic.id)?.running, {
    timeoutMs: 8000,
    label: 'conflict card reviewed',
  })

  await assert.rejects(
    () => engine.orchestrator.mergeBuild({ todoId: failTodo.id }),
    err => err.outcome === 'conflict',
  )
  await waitUntil(() => chiefWakes.some(w => w.includes('[infinite-code 自动唤醒 | merge_failed]')), {
    timeoutMs: 8000,
    label: 'merge_failed wake delivered',
  })
  const mergeFailedWake = chiefWakes.find(w => w.includes('[infinite-code 自动唤醒 | merge_failed]'))
  assert.match(mergeFailedWake, /基准提示: 基准分支 main 已前进.*预检合并存在冲突：README\.md/)
  assert.equal((await inspectRepo(repo)).clean, true)
  assert.ok(c0)
  assert.deepEqual(events.failures, [])
})
