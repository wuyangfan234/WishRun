// @tier integration @area merge
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  captureWorktreeSnapshot,
  classifyMergeOutcome,
  cleanupBootstrapSymlinks,
  commitWorktreeChanges,
  ensureWorktree,
  gitExec,
  inspectProjectRepoReadOnly,
  inspectRepo,
  isCommitMergedInto,
  listProjectBranches,
  listProjectCommits,
  listProjectTree,
  mergeWorktreeBranch,
  parseGithubRepoInput,
  readProjectCommitDiff,
  readProjectFile,
  readReviewBinding,
  removeWorktree,
  reviewBindingProblem,
  searchProjectFiles,
} from '../src/core/git-engine.mjs'
import { readNodeDeclaration, resolveGateNode, runDeterministicTestGate } from '../src/core/gate-runner.mjs'
import { detailLines, runLine } from '../scripts/test-tracks.mjs'
import { makeTempRoot, tempDir } from './helpers/temp-dir.mjs'

async function makeTempRepo() {
  const dir = makeTempRoot('ic-git-test-')
  const repoDir = join(dir, 'repo')
  mkdirSync(repoDir, { recursive: true })
  await gitExec(['init', '-b', 'main'], { cwd: repoDir })
  await gitExec(['config', 'user.email', 'tester@infinite-code.local'], { cwd: repoDir })
  await gitExec(['config', 'user.name', 'Infinite Tester'], { cwd: repoDir })
  writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\n')
  writeFileSync(join(repoDir, 'README.md'), '# Demo Repo\nHello infinite-code\n')
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  writeFileSync(join(repoDir, 'src', 'math.mjs'), 'export const add = (a, b) => a + b\n')
  // Create a local node_modules directory to verify symlink bootstrap
  mkdirSync(join(repoDir, 'node_modules', 'dummy-pkg'), { recursive: true })
  writeFileSync(join(repoDir, 'node_modules', 'dummy-pkg', 'index.js'), 'module.exports = 1\n')
  await gitExec(['add', '-A'], { cwd: repoDir })
  await gitExec(['commit', '-m', 'init commit'], { cwd: repoDir })
  return { dir, repoDir }
}

test('git-engine: worktree isolation, symlink bootstrap/cleanup, diff snapshot, review binding, merge, and read-only browsing', async () => {
  const { dir, repoDir } = await makeTempRepo()
  try {
    assert.equal(parseGithubRepoInput('https://github.com/acme/demo.git')?.slug, 'acme/demo')
    assert.equal(parseGithubRepoInput('git@github.com:acme/demo.git')?.slug, 'acme/demo')
    assert.equal(parseGithubRepoInput('acme/demo')?.slug, 'acme/demo')

    const info = await inspectRepo(repoDir)
    assert.equal(info.isGitRepo, true)
    assert.equal(info.defaultBranch, 'main')
    assert.equal(info.clean, true)

    // Read-only browsing
    const ro = await inspectProjectRepoReadOnly(repoDir)
    assert.equal(ro.branches.length, 1)
    assert.equal(ro.recentCommits.length, 1)
    assert.equal((await listProjectBranches(repoDir))[0].name, 'main')
    const tree = listProjectTree(repoDir)
    assert.ok(tree.entries.some(e => e.name === 'README.md'))
    const file = readProjectFile(repoDir, 'src/math.mjs')
    assert.ok(file.content.includes('export const add'))
    assert.throws(() => readProjectFile(repoDir, '../../etc/passwd'), /拒绝访问/)
    const hits = await searchProjectFiles(repoDir, 'infinite-code')
    assert.equal(hits.length, 1)
    assert.equal(hits[0].path, 'README.md')

    // Create isolated worktree
    const wtDir = join(dir, 'worktrees', 'card-1')
    const wt = await ensureWorktree({ repoPath: repoDir, worktreePath: wtDir, branchName: 'infinite-code/card-1', baseBranch: 'main' })
    assert.equal(wt.branchName, 'infinite-code/card-1')
    assert.ok(wt.bootstrapped.includes('node_modules'))
    assert.equal(lstatSync(join(wtDir, 'node_modules')).isSymbolicLink(), true)

    // Modify and add files in worktree
    writeFileSync(join(wtDir, 'src', 'math.mjs'), 'export const add = (a, b) => a + b\nexport const mul = (a, b) => a * b\n')
    writeFileSync(join(wtDir, 'src', 'feature.mjs'), 'export const greeting = "hello"\n')

    const snapBeforeCommit = await captureWorktreeSnapshot({ repoPath: repoDir, worktreePath: wtDir, baseBranch: 'main', baseSha: wt.baseSha })
    assert.equal(snapBeforeCommit.diffs.length, 2)
    assert.equal(snapBeforeCommit.clean, false)

    // Commit changes (auto cleans bootstrap symlinks first)
    const committed = await commitWorktreeChanges(wtDir, 'feat: add mul and feature', { repoPath: repoDir })
    assert.equal(committed.committed, true)
    assert.ok(committed.headSha)
    assert.equal(existsSync(join(wtDir, 'node_modules')), false)

    // Review binding validation
    const binding = await readReviewBinding(wtDir)
    assert.equal(binding.clean, true)
    assert.equal(binding.headSha, committed.headSha)
    assert.equal(reviewBindingProblem({ reviewSha: committed.headSha }, binding), '')
    assert.ok(reviewBindingProblem({ reviewSha: '00000000' }, binding).includes('不一致'))

    // Merge branch back to main
    const merged = await mergeWorktreeBranch({
      repoPath: repoDir,
      worktreePath: wtDir,
      branchName: 'infinite-code/card-1',
      baseBranch: 'main',
      commitMessage: 'feat(#1): merge card-1',
      expectedReviewSha: committed.headSha,
    })
    assert.equal(merged.ok, true)
    assert.equal(merged.outcome, 'merged')
    assert.equal(await isCommitMergedInto(repoDir, committed.headSha, 'main'), true)
    assert.equal(readFileSync(join(repoDir, 'src', 'feature.mjs'), 'utf8').trim(), 'export const greeting = "hello"')

    // Inspect commit diff on main
    const commits = await listProjectCommits(repoDir, { limit: 5 })
    assert.ok(commits.length >= 2)
    const cdiff = await readProjectCommitDiff(repoDir, committed.headSha)
    assert.ok(cdiff.diffs.some(d => d.path === 'src/feature.mjs'))

    // Cleanup worktree + branch
    const removed = await removeWorktree({ repoPath: repoDir, worktreePath: wtDir, branchName: 'infinite-code/card-1', deleteBranch: true })
    assert.equal(removed.ok, true)
    assert.equal(existsSync(wtDir), false)
    assert.deepEqual(cleanupBootstrapSymlinks(repoDir, wtDir), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('git-engine: merge conflict rolls back cleanly and classifies outcome', async () => {
  const { dir, repoDir } = await makeTempRepo()
  try {
    const wtDir = join(dir, 'worktrees', 'conflict-1')
    await ensureWorktree({ repoPath: repoDir, worktreePath: wtDir, branchName: 'infinite-code/conflict-1', baseBranch: 'main' })
    writeFileSync(join(wtDir, 'README.md'), '# Branch change\n')
    await commitWorktreeChanges(wtDir, 'branch edit', { repoPath: repoDir })

    // Competing edit on main
    writeFileSync(join(repoDir, 'README.md'), '# Main change\n')
    await gitExec(['add', 'README.md'], { cwd: repoDir })
    await gitExec(['commit', '-m', 'main edit'], { cwd: repoDir })

    await assert.rejects(
      () => mergeWorktreeBranch({ repoPath: repoDir, worktreePath: wtDir, branchName: 'infinite-code/conflict-1', baseBranch: 'main' }),
      err => {
        assert.equal(err.outcome, 'conflict')
        assert.equal(classifyMergeOutcome(err), 'conflict')
        return true
      },
    )
    // Main repo must be clean after automatic merge --abort
    assert.equal((await inspectRepo(repoDir)).clean, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('gate-runner: pass, failure extraction, .node-version matching, and process-group timeout kill', async () => {
  const dir = makeTempRoot('ic-gate-test-')
  try {
    // 1. Passing command
    const pass = await runDeterministicTestGate({ command: 'node -e "console.log(\'all green\')"', cwd: dir, timeoutMs: 5000 })
    assert.equal(pass.executed, true)
    assert.equal(pass.exitCode, 0)
    assert.ok(pass.summary.startsWith('Passed (rc=0'))
    assert.deepEqual(pass.failures, [])

    // 2. Failing test case extraction (TAP + Jest style)
    const fail = await runDeterministicTestGate({
      command: `node -e "console.log('not ok 1 - handles empty input'); console.log('✖ rejects invalid token'); process.exit(1)"`,
      cwd: dir,
      timeoutMs: 5000,
    })
    assert.equal(fail.exitCode, 1)
    assert.equal(fail.failureCount, 2)
    assert.deepEqual(fail.failures, ['handles empty input', 'rejects invalid token'])
    assert.ok(fail.summary.includes('失败用例 2 条'))

    // 3. .node-version match & mismatch
    const major = process.version.replace(/^v/, '').split('.')[0]
    writeFileSync(join(dir, '.node-version'), `${major}\n`)
    const decl = readNodeDeclaration(dir)
    assert.deepEqual(decl.parts, [Number(major)])
    const resolved = await resolveGateNode(dir)
    assert.equal(resolved.ok, true)

    writeFileSync(join(dir, '.node-version'), '99.9.9\n')
    const mismatch = await runDeterministicTestGate({ command: 'echo ok', cwd: dir })
    assert.equal(mismatch.executed, false)
    assert.equal(mismatch.exitCode, 127)
    assert.ok(mismatch.summary.includes('Node version mismatch'))
    rmSync(join(dir, '.node-version'))

    // 4. Timeout kills the shell and the Node child
    const t0 = Date.now()
    const timed = await runDeterministicTestGate({ command: 'node -e "setTimeout(() => {}, 30000)"', cwd: dir, timeoutMs: 350 })
    const elapsed = Date.now() - t0
    assert.equal(timed.timedOut, true)
    assert.equal(timed.exitCode, 124)
    assert.ok(elapsed < 6000, `timeout cleanup took too long: ${elapsed}ms`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#396 gate summary ends with the totals of the test runner, also when the reasons of the failures follow them', async t => {
  const { root } = tempDir(t, 'ic-k396-summary-')
  const gate = async (lines, exitCode) => {
    writeFileSync(join(root, 'run.cjs'), `require('node:fs').writeSync(1, ${JSON.stringify(`${lines.join('\n')}\n`)})\nprocess.exit(${exitCode})\n`)
    return runDeterministicTestGate({ command: 'node run.cjs', cwd: root, timeoutMs: 20_000 })
  }
  const totals = (files, failed) => `[run-tests] ${runLine(
    [{ tier: 'render', files: Array(files).fill('x') }], [{ seen: { tests: 3126, failed, skipped: 6 } }], 329_000)}`
  const failure = (what, message) => ({ file: 'test/tabs.test.mjs', what, message, at: 'test/tabs.test.mjs:615:12' })
  const details = problems => detailLines(problems).map(line => `[run-tests] ${line}`)

  const reason = 'failures=1: 390-zh-light [memories]: occluded header buttons ["历史"]'
  const failed = await gate(['not ok 1 - tabs stay put', totals(337, 1), ...details([failure('tabs stay put', reason)])], 1)
  assert.match(failed.summary, /^Failed \(rc=1, /)
  assert.ok(failed.summary.endsWith(` | 失败用例 1 条：tabs stay put | ${totals(337, 1)}`), failed.summary)
  assert.ok(failed.outputTail.trimEnd().endsWith(`:: tabs stay put | ${reason}`), failed.outputTail)

  // Twenty long reasons take up nearly all a gate keeps.
  const many = await gate([totals(337, 20), ...details(Array.from({ length: 20 }, (_, i) => failure(`case ${i}`, 'y'.repeat(900))))], 1)
  assert.ok(many.summary.endsWith(` | ${totals(337, 20)}`), many.summary)

  // A run inside a test prints totals of its own, before the run that counts.
  const nested = await gate([totals(2, 1), totals(337, 0)], 0)
  assert.match(nested.summary, /^Passed \(rc=0, /)
  assert.ok(nested.summary.endsWith(` | ${totals(337, 0)}`), nested.summary)

  // A single process (IC_TEST_TRACKS=0) or another project's runner has no such line.
  for (const exitCode of [0, 1]) {
    const plain = await gate(['# fail 1', '[run-tests] 渲染锁已释放', '# duration_ms 12.5', ''], exitCode)
    assert.ok(plain.summary.endsWith(') | # duration_ms 12.5'), plain.summary)
  }
  assert.match((await gate([], 1)).summary, /^Failed \(rc=1, [\d.]+s, node v[\d.]+\)$/)
})

test('git-engine: mergeWorktreeBranch restores original user-feature branch on both success and conflict', async () => {
  const { dir, repoDir } = await makeTempRepo()
  try {
    // User is actively working on user-feature branch in main repo
    await gitExec(['checkout', '-b', 'user-feature'], { cwd: repoDir })
    writeFileSync(join(repoDir, 'user-work.txt'), 'wip on user-feature\n')
    await gitExec(['add', 'user-work.txt'], { cwd: repoDir })
    await gitExec(['commit', '-m', 'user feature work'], { cwd: repoDir })

    // 1. Successful merge into main must restore main repo back to user-feature
    const wtOk = join(dir, 'worktrees', 'card-ok')
    await ensureWorktree({ repoPath: repoDir, worktreePath: wtOk, branchName: 'infinite-code/card-ok', baseBranch: 'main' })
    writeFileSync(join(wtOk, 'src', 'ok.mjs'), 'export const ok = true\n')
    const committedOk = await commitWorktreeChanges(wtOk, 'feat: ok', { repoPath: repoDir })

    const merged = await mergeWorktreeBranch({
      repoPath: repoDir,
      worktreePath: wtOk,
      branchName: 'infinite-code/card-ok',
      baseBranch: 'main',
      expectedReviewSha: committedOk.headSha,
    })
    assert.equal(merged.ok, true)
    assert.equal(await isCommitMergedInto(repoDir, committedOk.headSha, 'main'), true)
    const branchAfterSuccess = (await gitExec(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: repoDir })).stdout.trim()
    assert.equal(branchAfterSuccess, 'user-feature')

    // 2. Conflicting merge must abort and still restore main repo back to user-feature
    const wtConflict = join(dir, 'worktrees', 'card-conflict')
    await ensureWorktree({ repoPath: repoDir, worktreePath: wtConflict, branchName: 'infinite-code/card-conflict', baseBranch: 'main' })
    writeFileSync(join(wtConflict, 'README.md'), '# Conflict from card\n')
    await commitWorktreeChanges(wtConflict, 'conflict card edit', { repoPath: repoDir })

    // Advance main with competing change, then switch back to user-feature
    await gitExec(['checkout', 'main'], { cwd: repoDir })
    writeFileSync(join(repoDir, 'README.md'), '# Conflict from main\n')
    await gitExec(['add', 'README.md'], { cwd: repoDir })
    await gitExec(['commit', '-m', 'main competing edit'], { cwd: repoDir })
    await gitExec(['checkout', 'user-feature'], { cwd: repoDir })

    await assert.rejects(
      () => mergeWorktreeBranch({ repoPath: repoDir, worktreePath: wtConflict, branchName: 'infinite-code/card-conflict', baseBranch: 'main' }),
      err => err.outcome === 'conflict',
    )
    const branchAfterConflict = (await gitExec(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: repoDir })).stdout.trim()
    assert.equal(branchAfterConflict, 'user-feature')
    assert.equal((await inspectRepo(repoDir)).clean, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('git-engine: listProjectCommits blocks git option injection (--output=...)', async () => {
  const { dir, repoDir } = await makeTempRepo()
  try {
    const evilOut = join(dir, 'pwned-by-git-log.txt')
    await assert.rejects(
      () => listProjectCommits(repoDir, { branch: `--output=${evilOut}` }),
      /非法的 Git/,
    )
    assert.equal(existsSync(evilOut), false)

    // Valid branch and HEAD continue to work
    const mainCommits = await listProjectCommits(repoDir, { branch: 'main', limit: 5 })
    assert.ok(mainCommits.length >= 1)
    const headCommits = await listProjectCommits(repoDir, { branch: 'HEAD', limit: 5 })
    assert.ok(headCommits.length >= 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('git-engine: readProjectFile & listProjectTree block symlink escape and untracked .env leaks', async () => {
  const { dir, repoDir } = await makeTempRepo()
  try {
    const outsideSecret = join(dir, 'outside-secret.txt')
    writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_REPO\n')
    const outsideDir = join(dir, 'outside-dir')
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, 'leak.txt'), 'OUTSIDE_DIR_LEAK\n')

    if (process.platform === 'win32') await gitExec(['config', 'core.symlinks', 'true'], { cwd: repoDir })
    // Untracked symlink pointing outside repo + untracked .env + symlinked external dir
    symlinkSync(outsideSecret, join(repoDir, 'escape-link.txt'))
    symlinkSync(outsideDir, join(repoDir, 'escape-dir'), process.platform === 'win32' ? 'junction' : 'dir')
    writeFileSync(join(repoDir, '.env'), 'SECRET_KEY=do-not-leak\n')

    // Even if a symlink were committed into HEAD, readProjectFile must reject it
    symlinkSync(outsideSecret, join(repoDir, 'committed-link.txt'))
    await gitExec(['add', 'committed-link.txt'], { cwd: repoDir })
    await gitExec(['commit', '-m', 'add committed symlink'], { cwd: repoDir })

    // readProjectFile blocks untracked .env, untracked symlink, committed symlink, absolute/dash/null paths
    assert.throws(() => readProjectFile(repoDir, '.env'), /未被 HEAD 跟踪|不存在/)
    assert.throws(() => readProjectFile(repoDir, 'escape-link.txt'), /未被 HEAD 跟踪|不存在/)
    assert.throws(() => readProjectFile(repoDir, 'committed-link.txt'), /符号链接/)
    assert.throws(() => readProjectFile(repoDir, '/etc/passwd'), /绝对路径/)
    assert.throws(() => readProjectFile(repoDir, '-p'), /非法文件路径/)
    assert.throws(() => readProjectFile(repoDir, 'README.md\0.txt'), /非法文件路径/)

    // Tracked regular file still reads cleanly via git show HEAD:<path>
    const readme = readProjectFile(repoDir, 'README.md')
    assert.ok(readme.content.includes('Hello infinite-code'))

    // listProjectTree skips all symlinks and blocks symlink dir traversal
    const tree = listProjectTree(repoDir)
    const names = tree.entries.map(e => e.name)
    assert.equal(names.includes('escape-link.txt'), false)
    assert.equal(names.includes('escape-dir'), false)
    assert.equal(names.includes('committed-link.txt'), false)
    assert.throws(() => listProjectTree(repoDir, 'escape-dir'), /拒绝访问/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
