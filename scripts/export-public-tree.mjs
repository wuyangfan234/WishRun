#!/usr/bin/env node
// Derive the public tree from one commit of this repo. Zero dependencies.
//
//   node scripts/export-public-tree.mjs <targetDir> [--ref HEAD] [--exclude <path|dir/>]... [--json]
//   node scripts/export-public-tree.mjs --verify <exportDir> [--repo <devRepo>]
//
// Export reads blobs from the commit (git ls-tree + git cat-file), never from the working tree, so uncommitted or
// ignored local files cannot leak in. <targetDir> must not exist or be empty and must lie outside the repo.
// The tree gets PUBLIC-TREE-MANIFEST.json: every exported file (path, mode, git blob id), every exclusion rule with
// its count, the transforms applied, and dangling links left behind. No absolute paths, no timestamps, so two
// exports of the same commit are byte-identical.
//
// --verify checks both directions after `git init && git add -A && git commit` in the export:
//   source blobs = exported + excluded (disjoint), and `git ls-tree -r HEAD` of the export = manifest files + manifest.
// Exit status: 0 ok, 1 verification mismatch, 2 usage / refused.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync, chmodSync } from 'node:fs'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const MANIFEST = 'PUBLIC-TREE-MANIFEST.json'
const SCHEMA = 'infinite-code/public-tree-manifest@1'

/**
 * Files that exist only to build, test or measure the official site (site/). They read or write site/, so they stay in
 * the dev repo with it. website/ holds the source that site/ is built from. An entry ending in `/` is a directory; any other entry matches that path or anything below it.
 */
export const SITE_TOOLING = Object.freeze([
  'test/site.test.mjs', 'test/site-render.test.mjs', 'scripts/site-assets.mjs', 'scripts/site-assets.json',
  '.agents/skills/site-assets/', '.agents/tools/site-perf-probe', 'website/',
])
const underSiteTooling = p => SITE_TOOLING.some(x => (x.endsWith('/') ? p.startsWith(x) : p === x || p.startsWith(`${x}/`)))

/** Release tooling only the maintainer runs (#383), and its tests. They stay in the dev repo. */
export const RELEASE_TOOLING = Object.freeze([
  'scripts/publish-public-release.mjs', 'test/audit-c-publish-safety.test.mjs', 'test/public-release-gate.test.mjs',
])

export const DEV_TEST_TOOLING = Object.freeze([
  'scripts/run-tests.mjs', 'scripts/run-with-temp.mjs', 'scripts/test-affected.mjs', 'scripts/test-areas.mjs',
  'scripts/test-tiers.mjs', 'scripts/test-tracks.mjs', 'scripts/test-cache.mjs', 'scripts/test-cache-trace.mjs',
  'scripts/test-graph.mjs', 'scripts/test-profile.mjs', 'scripts/test-profile-reporter.mjs',
  'scripts/test-gate-progress-reporter.mjs', 'scripts/mutate-runner.mjs', 'scripts/export-fixture.mjs',
  'scripts/audit-i18n-shared-keys.mjs',
])

/**
 * Ordered exclusion rules; the first match wins. `paths: true` lists every excluded path in the manifest. `dirs` are the
 * directories a rule removes as a whole, so Markdown links to the directory itself are unlinked too.
 */
export const EXCLUDE_RULES = Object.freeze([
  { id: 'evidence', reason: '真实进程取证件，不随公开树发布', match: p => p.startsWith('evidence/'), paths: false, dirs: ['evidence/'] },
  { id: 'local-runtime', reason: '本机运行时产物目录', match: p => p.startsWith('.local/'), paths: true, dirs: ['.local/'] },
  {
    id: 'internal-audit', reason: '内部审计与公开准备件',
    match: p => ['docs/evidence-redaction-report.md', 'docs/oss-pre-public-audit.md', 'docs/public-export.md'].includes(p),
    paths: true,
  },
  {
    id: 'acp-probe-captures', reason: 'acp-probe/ 下除探针源码外的本机实测输出',
    match: p => p.startsWith('acp-probe/') && !/^acp-probe\/[^/]+\.mjs$/.test(p), paths: true,
  },
  // #152: the public manifest counts the site's files (and their path-set hash) without naming them.
  { id: 'site', reason: '官网源码只保留本机，不随公开树发布', match: p => p.startsWith('site/'), paths: false, dirs: ['site/'] },
  {
    id: 'site-tooling', reason: '官网工程、专用测试、素材脚本、技能与性能探针：读写 site/，随官网源码只保留本机',
    match: underSiteTooling, paths: true, dirs: SITE_TOOLING.filter(x => x.endsWith('/')),
  },
  {
    id: 'release-tooling', reason: '维护者专用的公开发布脚本及其测试，只保留本机',
    match: p => RELEASE_TOOLING.includes(p), paths: true,
  },
  { id: 'dev-tests', reason: '本仓自用测试，不随公开树发布', match: p => p.startsWith('test/'), paths: false, dirs: ['test/'] },
  {
    id: 'dev-test-tooling', reason: '本仓自用测试脚本，不随公开树发布',
    match: p => DEV_TEST_TOOLING.includes(p), paths: true,
  },
])

/** Listed in the task's default exclusions but kept: removing them breaks retained files. */
export const KEPT_ON_PURPOSE = Object.freeze([
  {
    path: 'docs/readme-fact-check.md',
    reason: 'README 文档索引与 test/readme.test.mjs 必需；内容只引用源码和测试行号，扫描 0 命中',
  },
  {
    path: 'docs/archive/04-oss-alignment.md',
    reason: 'harness.json 字段表（§4.2）的唯一出处：src/doctor.mjs、src/shared/errors.mjs、i18n 修复提示与 docs/errors.md 都指向它',
  },
])

/** Files whose markdown table rows are dropped when every local link in the row points at an excluded path. */
export const TRANSFORM_FILES = Object.freeze(['README.md', 'README.en.md'])

const TEXT_EXT = /\.(md|mjs|js|jsx|cjs|ts|json|jsonl|sh|py|ya?ml|txt|css|html)$/i

const git = (cwd, args, opts = {}) => execFileSync('git', ['-C', cwd, ...args], { maxBuffer: 1 << 30, ...opts })

export function blobId(buf) {
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex')
}

const sha256 = s => createHash('sha256').update(s).digest('hex')

/** [{ mode, type, sha, path }] for every entry of the commit. Symlinks and submodules are refused. */
export function lsTree(repo, ref) {
  const out = git(repo, ['ls-tree', '-r', '-z', '--full-tree', ref]).toString('utf8')
  return out.split('\0').filter(Boolean).map(line => {
    const tab = line.indexOf('\t')
    const [mode, type, sha] = line.slice(0, tab).split(' ')
    return { mode, type, sha, path: line.slice(tab + 1) }
  })
}

function readBlobs(repo, shas) {
  const unique = [...new Set(shas)]
  const buf = git(repo, ['cat-file', '--batch'], { input: unique.join('\n') + '\n' })
  const blobs = new Map()
  let at = 0
  while (at < buf.length) {
    const nl = buf.indexOf(0x0a, at)
    const [sha, type, size] = buf.toString('utf8', at, nl).split(' ')
    if (type !== 'blob') throw new Error(`cat-file: ${sha} is ${type}`)
    const start = nl + 1
    blobs.set(sha, buf.subarray(start, start + Number(size)))
    at = start + Number(size) + 1
  }
  return blobs
}

/** Paths a .gitignore would ignore if they were untracked (tracked-but-ignored runtime artifacts). */
function gitignored(repo, paths) {
  if (!paths.length) return new Set()
  try {
    const out = git(repo, ['check-ignore', '--no-index', '-z', '--stdin'], { input: paths.join('\0') + '\0' })
    return new Set(out.toString('utf8').split('\0').filter(Boolean))
  } catch (e) {
    if (e.status === 1) return new Set() // nothing ignored
    throw e
  }
}

/** Partition the commit's blobs into exported and excluded. */
export function classify(entries, { ignored = new Set(), extra = [] } = {}) {
  const rules = [
    ...EXCLUDE_RULES,
    { id: 'gitignored', reason: '.gitignore 列出的运行时产物', match: p => ignored.has(p), paths: true },
    ...extra.map(x => ({
      id: 'cli-exclude', reason: '命令行 --exclude', paths: true,
      match: p => (x.endsWith('/') ? p.startsWith(x) : p === x),
    })),
  ]
  const exported = []
  const excluded = new Map(rules.map(r => [r.id, { reason: r.reason, listPaths: r.paths, paths: [] }]))
  for (const e of entries) {
    if (e.type !== 'blob') throw new Error(`refusing ${e.type} entry ${e.path}`)
    if (e.mode === '120000') throw new Error(`refusing symlink ${e.path}`)
    if (e.mode !== '100644' && e.mode !== '100755') throw new Error(`refusing mode ${e.mode} for ${e.path}`)
    const rule = rules.find(r => r.match(e.path))
    if (rule) excluded.get(rule.id).paths.push(e.path)
    else exported.push(e)
  }
  return { exported, excluded }
}

const LINK_RE = /\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g

/** Local markdown link targets of one line, resolved to repo-relative paths (no #fragment). */
function localTargets(file, line) {
  const out = []
  for (const [, raw] of line.matchAll(LINK_RE)) {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(raw)) continue
    const target = posix.normalize(posix.join(posix.dirname(file), raw.split('#')[0]))
    if (!target.startsWith('..')) out.push(target)
  }
  return out
}

export function isExcludedTarget(target, excludedSet, excludedDirs) {
  const t = target.replace(/\/$/, '')
  return excludedSet.has(t) || excludedDirs.some(d => t === d.slice(0, -1) || t.startsWith(d))
}

/** Drop table rows whose every local link targets an excluded path. Returns { text, dropped }. */
export function dropExcludedRows(file, text, isExcluded) {
  const dropped = []
  const lines = text.split('\n').filter((line, i) => {
    if (!line.startsWith('|')) return true
    const targets = localTargets(file, line)
    if (targets.length && targets.every(isExcluded)) {
      dropped.push(i + 1)
      return false
    }
    return true
  })
  return { text: lines.join('\n'), dropped }
}

/**
 * Turn `[label](target)` into `label` when target is excluded; images `![alt](target)` become `alt`.
 * Returns { text, unlinked } where unlinked counts replaced links.
 */
export function unlinkExcluded(file, text, isExcluded) {
  let unlinked = 0
  const out = text.split('\n').map(line => line.replace(/(!?)\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (all, bang, label, raw) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(raw)) return all
    const target = posix.normalize(posix.join(posix.dirname(file), raw.split('#')[0]))
    if (target.startsWith('..') || !isExcluded(target)) return all
    unlinked += 1
    return label
  }))
  return { text: out.join('\n'), unlinked }
}

function excludedDirsOf(excluded) {
  const dirs = EXCLUDE_RULES.flatMap(r => r.dirs || [])
  for (const { paths } of excluded.values()) for (const p of paths) if (p.endsWith('/')) dirs.push(p)
  return dirs
}

export function buildExport(repo, { ref = 'HEAD', extra = [] } = {}) {
  const commit = git(repo, ['rev-parse', '--verify', `${ref}^{commit}`]).toString().trim()
  const tree = git(repo, ['rev-parse', `${commit}^{tree}`]).toString().trim()
  const entries = lsTree(repo, commit)
  if (entries.some(e => e.path === MANIFEST)) throw new Error(`${MANIFEST} must not be committed in the source repo`)
  const ignored = gitignored(repo, entries.map(e => e.path))
  const { exported, excluded } = classify(entries, { ignored, extra })
  const blobs = readBlobs(repo, exported.map(e => e.sha))
  const excludedSet = new Set([...excluded.values()].flatMap(x => x.paths))
  const excludedDirs = excludedDirsOf(excluded)
  const isExcluded = t => isExcludedTarget(t, excludedSet, excludedDirs)

  const transforms = []
  const files = exported.map(e => {
    let content = blobs.get(e.sha)
    const t = { path: e.path, sourceBlob: e.sha, rules: [] }
    if (e.path === 'package.json') {
      const pkg = JSON.parse(content.toString('utf8'))
      const removed = Object.keys(pkg.scripts ?? {}).filter(name => /^(?:pre)?test(?::|$)/.test(name))
      if (removed.length) {
        for (const name of removed) delete pkg.scripts[name]
        t.rules.push('drop-dev-test-scripts')
        t.removedScripts = removed
        content = Buffer.from(JSON.stringify(pkg, null, 2) + '\n')
      }
    } else if (e.path.endsWith('.md')) {
      let text = content.toString('utf8')
      if (TRANSFORM_FILES.includes(e.path)) {
        const r = dropExcludedRows(e.path, text, isExcluded)
        if (r.dropped.length) {
          text = r.text
          t.rules.push('drop-table-rows-linking-excluded')
          t.droppedLines = r.dropped
        }
      }
      const u = unlinkExcluded(e.path, text, isExcluded)
      if (u.unlinked) {
        text = u.text
        t.rules.push('unlink-excluded-targets')
        t.unlinked = u.unlinked
      }
      if (TRANSFORM_FILES.includes(e.path) || e.path === 'CONTRIBUTING.md') {
        const stripped = text.replace(/^<!-- dev-only -->\r?\n[\s\S]*?^<!-- \/dev-only -->\r?\n?/gm, '')
        if (/^<!-- \/?dev-only -->/m.test(stripped)) throw new Error(`unpaired dev-only marker in ${e.path}`)
        if (stripped !== text) {
          text = stripped
          t.rules.push('drop-dev-only-sections')
        }
      }
      if (t.rules.length) content = Buffer.from(text, 'utf8')
    }
    const blob = blobId(content)
    if (t.rules.length) transforms.push({ ...t, exportedBlob: blob })
    return { path: e.path, mode: e.mode, blob, content }
  })

  // Links left pointing at excluded paths (reported, not rewritten).
  const dangling = {}
  let danglingTotal = 0
  for (const f of files) {
    if (!f.path.endsWith('.md')) continue
    f.content.toString('utf8').split('\n').forEach(line => {
      const n = localTargets(f.path, line).filter(isExcluded).length
      if (n) {
        dangling[f.path] = (dangling[f.path] || 0) + n
        danglingTotal += n
      }
    })
  }
  // Plain-text mentions of individually excluded files (not directory mentions) in retained text files.
  const named = [...excluded.values()].filter(x => x.listPaths).flatMap(x => x.paths)
  const mentions = {}
  for (const f of files) {
    if (!TEXT_EXT.test(f.path)) continue
    const text = f.content.toString('utf8')
    for (const p of named) if (text.includes(p)) (mentions[p] ||= []).push(f.path)
  }
  for (const k of Object.keys(mentions)) mentions[k].sort()

  const sourceBlobs = entries.length
  const excludedTotal = excludedSet.size
  const manifest = {
    schema: SCHEMA,
    generatedBy: 'scripts/export-public-tree.mjs',
    source: { commit, tree },
    counts: { sourceBlobs, exportedBlobs: files.length, excludedBlobs: excludedTotal, transformedFiles: transforms.length },
    // Content fingerprint of the exported files only: equal across source commits that differ only in excluded paths.
    filesSha256: sha256(files.map(f => `${f.mode} ${f.blob} ${f.path}`).sort().join('\n')),
    excluded: Object.fromEntries([...excluded].map(([id, x]) => [id, {
      reason: x.reason,
      count: x.paths.length,
      pathsSha256: sha256(x.paths.slice().sort().join('\n')),
      ...(x.listPaths ? { paths: x.paths.slice().sort() } : {}),
    }])),
    keptOnPurpose: KEPT_ON_PURPOSE.filter(k => files.some(f => f.path === k.path)),
    transforms,
    danglingLinks: { total: danglingTotal, byFile: Object.fromEntries(Object.entries(dangling).sort()) },
    mentionsOfExcludedFiles: mentions,
    files: files.map(({ path, mode, blob }) => ({ path, mode, blob })).sort((a, b) => (a.path < b.path ? -1 : 1)),
  }
  if (sourceBlobs !== files.length + excludedTotal) throw new Error('internal: exported + excluded != source')
  return { manifest, files, excluded }
}

function assertTarget(repo, target) {
  const abs = resolve(target)
  const realRepo = realpathSync(repo)
  // Resolve symlinks through the nearest existing ancestor, so `<repo>/new/dir` is caught even if `new/` is absent.
  let anchor = abs
  while (!existsSync(anchor)) anchor = dirname(anchor)
  const probe = join(realpathSync(anchor), relative(anchor, abs))
  const rel = relative(realRepo, probe)
  if (!rel.startsWith('..') && !rel.startsWith(sep)) throw Object.assign(new Error(`target ${target} is inside the repo`), { exit: 2 })
  if (existsSync(abs) && readdirSync(abs).length) throw Object.assign(new Error(`target ${target} is not empty`), { exit: 2 })
  return abs
}

export function writeExport(target, { manifest, files }) {
  mkdirSync(target, { recursive: true })
  for (const f of files) {
    const p = join(target, ...f.path.split('/'))
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, f.content)
    chmodSync(p, f.mode === '100755' ? 0o755 : 0o644)
  }
  writeFileSync(join(target, MANIFEST), JSON.stringify(manifest, null, 2) + '\n')
}

/** Bidirectional check of an export that has been committed. Returns a list of problems (empty = ok). */
export function verifyExport(exportDir, repo) {
  const problems = []
  const manifest = JSON.parse(readFileSync(join(exportDir, MANIFEST), 'utf8'))
  if (manifest.schema !== SCHEMA) problems.push(`schema ${manifest.schema}`)
  const actual = lsTree(exportDir, 'HEAD').filter(e => e.path !== MANIFEST)
  const want = new Map(manifest.files.map(f => [f.path, f]))
  const got = new Map(actual.map(e => [e.path, e]))
  for (const [p, f] of want) {
    const g = got.get(p)
    if (!g) problems.push(`missing in export commit: ${p}`)
    else if (g.sha !== f.blob || g.mode !== f.mode) problems.push(`differs: ${p}`)
  }
  for (const p of got.keys()) if (!want.has(p)) problems.push(`not in manifest: ${p}`)
  if (!lsTree(exportDir, 'HEAD').some(e => e.path === MANIFEST)) problems.push(`${MANIFEST} not committed`)
  const c = manifest.counts
  const excludedSum = Object.values(manifest.excluded).reduce((n, x) => n + x.count, 0)
  if (c.exportedBlobs !== manifest.files.length) problems.push('counts.exportedBlobs != files.length')
  if (c.excludedBlobs !== excludedSum) problems.push('counts.excludedBlobs != sum of rules')
  if (c.sourceBlobs !== c.exportedBlobs + c.excludedBlobs) problems.push('source != exported + excluded')
  const fp = sha256(actual.map(e => `${e.mode} ${e.sha} ${e.path}`).sort().join('\n'))
  if (fp !== manifest.filesSha256) problems.push('filesSha256 does not match the export commit')
  if (repo) {
    const source = lsTree(repo, manifest.source.commit)
    if (source.length !== c.sourceBlobs) problems.push(`source commit has ${source.length} blobs, manifest says ${c.sourceBlobs}`)
    const exportedPaths = new Set(manifest.files.map(f => f.path))
    const transformed = new Set(manifest.transforms.map(t => t.path))
    let excludedSeen = 0
    for (const e of source) {
      if (exportedPaths.has(e.path)) {
        const f = want.get(e.path)
        if (!transformed.has(e.path) && f.blob !== e.sha) problems.push(`blob changed without a transform: ${e.path}`)
      } else excludedSeen += 1
    }
    if (excludedSeen !== c.excludedBlobs) problems.push(`source minus exported = ${excludedSeen}, manifest excluded = ${c.excludedBlobs}`)
    for (const [id, x] of Object.entries(manifest.excluded)) {
      if (x.paths && x.paths.some(p => exportedPaths.has(p))) problems.push(`rule ${id} lists an exported path`)
    }
  }
  return { manifest, problems, committedBlobs: actual.length + 1 }
}

function main(argv) {
  const valueOf = f => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null)
  const repo = resolve(valueOf('--repo') || dirname(dirname(fileURLToPath(import.meta.url))))
  if (argv.includes('--verify')) {
    const dir = valueOf('--verify')
    if (!dir) { console.error('usage: export-public-tree.mjs --verify <exportDir> [--repo <devRepo>]'); return 2 }
    const { manifest, problems, committedBlobs } = verifyExport(resolve(dir), existsSync(join(repo, '.git')) ? repo : null)
    const c = manifest.counts
    console.log(`source ${c.sourceBlobs} = exported ${c.exportedBlobs} + excluded ${c.excludedBlobs}; export commit blobs ${committedBlobs} (incl. ${MANIFEST})`)
    for (const p of problems) console.log(`PROBLEM\t${p}`)
    console.log(problems.length ? `verify: ${problems.length} problem(s)` : 'verify: ok')
    return problems.length ? 1 : 0
  }
  const flagsWithValue = new Set(['--ref', '--exclude', '--repo'])
  const positional = argv.filter((a, i) => !a.startsWith('--') && !flagsWithValue.has(argv[i - 1]))
  if (positional.length !== 1) {
    console.error('usage: export-public-tree.mjs <targetDir> [--ref HEAD] [--exclude <path|dir/>]... [--json]')
    return 2
  }
  const extra = argv.flatMap((a, i) => (a === '--exclude' ? [argv[i + 1]] : []))
  const target = assertTarget(repo, positional[0])
  const dirty = git(repo, ['status', '--porcelain', '--untracked-files=no']).toString().trim()
  const result = buildExport(repo, { ref: valueOf('--ref') || 'HEAD', extra })
  writeExport(target, result)
  const m = result.manifest
  if (argv.includes('--json')) { console.log(JSON.stringify(m, null, 2)); return 0 }
  console.log(`source ${m.source.commit.slice(0, 12)}: ${m.counts.sourceBlobs} blobs = exported ${m.counts.exportedBlobs} + excluded ${m.counts.excludedBlobs}`)
  console.log(`filesSha256 ${m.filesSha256}`)
  if (dirty) console.log('note: working tree has uncommitted changes; they are NOT exported (export reads the commit)')
  for (const [id, x] of Object.entries(m.excluded)) {
    console.log(`exclude\t${id}\t${x.count}\t${x.reason}`)
    for (const p of x.paths || []) console.log(`  - ${p}`)
  }
  for (const k of m.keptOnPurpose) console.log(`keep\t${k.path}\t${k.reason}`)
  for (const t of m.transforms) {
    console.log(`transform\t${t.path}\t${t.rules.join('+')}${t.droppedLines ? `\tdropped rows at lines ${t.droppedLines.join(',')}` : ''}${t.unlinked ? `\tunlinked ${t.unlinked}` : ''}`)
  }
  console.log(`dangling links to excluded paths: ${m.danglingLinks.total}`)
  for (const [f, n] of Object.entries(m.danglingLinks.byFile)) console.log(`  ${f}\t${n}`)
  for (const [p, fs] of Object.entries(m.mentionsOfExcludedFiles)) console.log(`mention\t${p}\t${fs.join(', ')}`)
  console.log(`wrote ${m.counts.exportedBlobs} files + ${MANIFEST}`)
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (e) {
    console.error(`export-public-tree: ${e.message}`)
    process.exitCode = e.exit || 2
  }
}
