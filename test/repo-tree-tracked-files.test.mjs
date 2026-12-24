// @tier integration @area merge
// The read-only repository browser shows HEAD (file contents come from `git show HEAD:<path>`), so its tree must list
// the files HEAD tracks — untracked caches and scratch files must not eat the 300-entry budget. Folders that are not
// a repository root (plain folders, a folder nested inside another repo) and repos without a commit fall back to the
// filesystem walk, which skips common cache directories. Every case runs against a throwaway git repo.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { listProjectTree } from '../src/core/git-engine.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

function git(cwd, ...args) {
  return execFileSync('git', [
    '-c', 'core.autocrlf=false',
    '-c', 'user.email=dev@example.com',
    '-c', 'user.name=Dev',
    '-c', 'commit.gpgsign=false',
    ...args,
  ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
}

function makeRepo() {
  const dir = makeTempRoot('ic-repo-tree-')
  const repo = join(dir, 'demo-app')
  mkdirSync(join(repo, 'src', 'pkg'), { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'README.md'), '# demo\n')
  writeFileSync(join(repo, 'src', 'app.py'), 'print(1)\n')
  writeFileSync(join(repo, 'src', 'pkg', 'mod.py'), 'X = 1\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'init')
  // Dirty working-tree edit must not override the HEAD blob size reported by listProjectTree.
  writeFileSync(join(repo, 'src', 'app.py'), 'print(1) # uncommitted working tree change\n')
  // Untracked caches plus a flood of untracked files that used to fill the whole entry budget.
  for (const cache of ['.pytest_cache', '.ruff_cache']) {
    mkdirSync(join(repo, cache, 'v', 'cache'), { recursive: true })
    writeFileSync(join(repo, cache, 'v', 'cache', 'nodeids'), '[]\n')
  }
  for (let i = 0; i < 320; i++) writeFileSync(join(repo, `${String(i).padStart(4, '0')}.tmp`), 'x')
  writeFileSync(join(repo, 'src', 'scratch.py'), 'untracked\n')
  return { dir, repo }
}

const names = entries => entries.map(e => e.name)

test('listProjectTree lists HEAD-tracked entries only; untracked caches and scratch files do not use the budget', () => {
  const { dir, repo } = makeRepo()
  try {
    const tree = listProjectTree(repo)
    assert.equal(tree.source, 'head')
    assert.equal(tree.path, '')
    assert.deepEqual(names(tree.entries), ['src', 'README.md'], 'tracked entries only, directories first')
    const src = tree.entries.find(e => e.name === 'src')
    assert.deepEqual(names(src.children), ['pkg', 'app.py'], 'untracked src/scratch.py is not listed')
    const app = src.children.find(e => e.name === 'app.py')
    assert.deepEqual(app, { name: 'app.py', path: 'src/app.py', type: 'file', size: 'print(1)\n'.length })
    assert.deepEqual(src.children.find(e => e.name === 'pkg').children, [], 'default depth 2 stops at grandchildren')

    // Expanding a folder lists tracked files only, with repo-relative paths.
    const sub = listProjectTree(repo, 'src', { depth: 3 })
    assert.equal(sub.source, 'head')
    assert.equal(sub.path, 'src')
    assert.deepEqual(names(sub.entries), ['pkg', 'app.py'])
    assert.deepEqual(sub.entries[0].children.map(e => e.path), ['src/pkg/mod.py'])

    // The budget counts tracked entries only.
    assert.equal(listProjectTree(repo, '', { maxEntries: 1 }).entries.length, 1)
    // An untracked folder has nothing tracked to show (stays in HEAD mode).
    const untrackedDir = listProjectTree(repo, '.pytest_cache')
    assert.equal(untrackedDir.source, 'head')
    assert.deepEqual(untrackedDir.entries, [])
  } finally {
    removeTempRoot(dir)
  }
})

test('listProjectTree keeps skipping tracked symlinks and refuses paths outside the repo', () => {
  const { dir, repo } = makeRepo()
  try {
    writeFileSync(join(dir, 'outside.txt'), 'outside\n')
    if (process.platform === 'win32') git(repo, 'config', 'core.symlinks', 'true')
    symlinkSync(join(dir, 'outside.txt'), join(repo, 'link.txt'))
    git(repo, 'add', 'link.txt')
    git(repo, 'commit', '-q', '-m', 'link')
    const tree = listProjectTree(repo)
    assert.equal(tree.source, 'head')
    assert.equal(names(tree.entries).includes('link.txt'), false)
    assert.throws(() => listProjectTree(repo, '../'), /拒绝访问/)
  } finally {
    removeTempRoot(dir)
  }
})

test('listProjectTree falls back to the filesystem (minus cache dirs) for non-git folders, nested folders and empty repos', () => {
  const dir = makeTempRoot('ic-repo-tree-')
  try {
    const plain = join(dir, 'plain')
    for (const d of ['.pytest_cache', '.ruff_cache', '__pycache__', '.mypy_cache', '.venv', '.tox', '.cache', 'lib']) {
      mkdirSync(join(plain, d), { recursive: true })
    }
    writeFileSync(join(plain, '.DS_Store'), 'x\n')
    writeFileSync(join(plain, 'lib', 'a.py'), 'a\n')
    const loose = listProjectTree(plain)
    assert.equal(loose.source, 'filesystem')
    assert.deepEqual(names(loose.entries), ['lib'], 'non-git folder: filesystem walk without cache dirs')

    const empty = join(dir, 'empty')
    mkdirSync(join(empty, '.ruff_cache'), { recursive: true })
    writeFileSync(join(empty, 'main.py'), 'm\n')
    git(empty, 'init', '-q', '-b', 'main')
    const unborn = listProjectTree(empty)
    assert.equal(unborn.source, 'filesystem', 'repo without HEAD falls back')
    assert.deepEqual(names(unborn.entries), ['main.py'])

    // A project folder nested inside another repository must not list the outer repository's HEAD.
    const outer = join(dir, 'outer')
    mkdirSync(join(outer, 'demo-app'), { recursive: true })
    writeFileSync(join(outer, 'outer-only.md'), 'outer\n')
    git(outer, 'init', '-q', '-b', 'main')
    git(outer, 'add', '-A')
    git(outer, 'commit', '-q', '-m', 'outer')
    writeFileSync(join(outer, 'demo-app', 'inner.py'), 'i\n')
    const nested = listProjectTree(join(outer, 'demo-app'))
    assert.equal(nested.source, 'filesystem')
    assert.deepEqual(names(nested.entries), ['inner.py'])
  } finally {
    removeTempRoot(dir)
  }
})
