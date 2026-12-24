// @tier integration
// #72 scripts/export-public-tree.mjs: exclusion rules, README row drop, manifest, and the bidirectional verify.
// Everything runs in a throwaway git repo under the OS temp dir; the real repo is only read for the rule check.
// #152 the official site (site/**) and the tests / scripts / skill / probe that read it stay in the dev repo only.
// #383 so do the release tooling and its test; verify-public-tree.sh runs without session variables and cleans up after itself.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  EXCLUDE_RULES, MANIFEST, RELEASE_TOOLING, buildExport, classify, dropExcludedRows, lsTree, unlinkExcluded, verifyExport, writeExport,
} from '../scripts/export-public-tree.mjs'
import { createFileGate } from './helpers/deterministic.mjs'
import { makeTempRoot, tempDir } from './helpers/temp-dir.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, 'scripts', 'export-public-tree.mjs')
const gitIn = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=dev@invalid', '-c', 'user.name=dev', '-c', 'commit.gpgsign=false', '-C', cwd, ...args], { encoding: 'utf8' })

const FIXTURE_72 = {
  '.gitignore': '*.log\n',
  'README.md': [
    '| 文档 | 用途 |', '| --- | --- |',
    '| [架构](docs/ARCHITECTURE.md) | 保留 |',
    '| [审计](docs/oss-pre-public-audit.md) | 去掉 |',
    '| [证据](evidence/k1/README.md) | 去掉 |',
    '| [混合](docs/ARCHITECTURE.md) · [证据](evidence/k1/README.md) | 保留 |',
    '', '见 [证据](evidence/k1/README.md)。', '',
  ].join('\n'),
  // #82: the English README goes through the same row drop.
  'README.en.md': [
    '| Document | Use |', '| --- | --- |',
    '| [Architecture](docs/ARCHITECTURE.md) | keep |',
    '| [Audit](docs/oss-pre-public-audit.md) | drop |',
    '', 'See [evidence](evidence/k1/README.md).', '',
  ].join('\n'),
  'docs/ARCHITECTURE.md': '# A\n\n[录屏](../evidence/k1/a.png)\n',
  'docs/oss-pre-public-audit.md': '# internal\n',
  'evidence/k1/README.md': '# k1\n',
  'acp-probe/acp-mcp-probe.mjs': '// probe\n',
  'acp-probe/out/summary.json': '{}\n',
  'src/x.mjs': 'export const x = 1\n',
  'run.log': 'tracked runtime artifact\n',
}

function fixtureRepo(files = FIXTURE_72) {
  const root = makeTempRoot('ic-ic72-export-')
  const repo = join(root, 'repo')
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, p)), { recursive: true })
    writeFileSync(join(repo, p), c)
  }
  gitIn(root, 'init', '-q', repo)
  gitIn(repo, 'add', '-A')
  if ('run.log' in files) gitIn(repo, 'add', '-f', 'run.log')
  gitIn(repo, 'commit', '-q', '-m', 'fixture')
  return { root, repo }
}

test('#72 classify: default exclusions and first-match-wins; symlinks are refused', () => {
  const e = (path, mode = '100644') => ({ path, mode, type: 'blob', sha: '0'.repeat(40) })
  const { exported, excluded } = classify([
    e('evidence/a.json'), e('.local/x'), e('docs/oss-pre-public-audit.md'), e('docs/evidence-redaction-report.md'),
    e('docs/public-export.md'), e('acp-probe/p.mjs'), e('acp-probe/run/frames.jsonl'), e('docs/readme-fact-check.md'),
    e('docs/archive/04-oss-alignment.md'), e('test/fixtures/recorded/a.jsonl'), e('scripts/x.sh', '100755'),
  ])
  assert.deepEqual(exported.map(x => x.path), [
    'acp-probe/p.mjs', 'docs/readme-fact-check.md', 'docs/archive/04-oss-alignment.md', 'test/fixtures/recorded/a.jsonl', 'scripts/x.sh',
  ])
  assert.equal(excluded.get('evidence').paths.length, 1)
  assert.equal(excluded.get('internal-audit').paths.length, 3)
  assert.deepEqual(excluded.get('acp-probe-captures').paths, ['acp-probe/run/frames.jsonl'])
  assert.throws(() => classify([e('link', '120000')]), /symlink/)
})

test('#72 dropExcludedRows: only rows whose every local link is excluded are dropped', () => {
  const isEx = t => t.startsWith('evidence/') || t === 'docs/x.md'
  const text = '| a | [x](docs/x.md) |\n| b | [y](docs/y.md) · [x](docs/x.md) |\n| c | [e](evidence/a) |\n| d | [w](https://e.invalid/evidence/a) |\n[x](docs/x.md)\n'
  const { text: out, dropped } = dropExcludedRows('README.md', text, isEx)
  assert.deepEqual(dropped, [1, 3])
  assert.equal(out, '| b | [y](docs/y.md) · [x](docs/x.md) |\n| d | [w](https://e.invalid/evidence/a) |\n[x](docs/x.md)\n')
})

test('#72 export → git init/commit → verify both directions; tampering is reported', () => {
  const { root, repo } = fixtureRepo()
  try {
    const target = join(root, 'out')
    const result = buildExport(repo)
    writeExport(target, result)
    const m = result.manifest
    assert.equal(m.counts.sourceBlobs, 10)
    assert.equal(m.counts.exportedBlobs, 6)
    assert.equal(m.counts.excludedBlobs, 4)
    assert.deepEqual(m.excluded.gitignored.paths, ['run.log'])
    assert.equal(m.excluded.evidence.paths, undefined, 'evidence paths are counted, not listed')
    assert.deepEqual(m.transforms.map(t => [t.path, t.rules, t.droppedLines, t.unlinked]), [
      ['README.en.md', ['drop-table-rows-linking-excluded', 'unlink-excluded-targets'], [4], 1],
      ['README.md', ['drop-table-rows-linking-excluded', 'unlink-excluded-targets'], [4, 5], 2],
      ['docs/ARCHITECTURE.md', ['unlink-excluded-targets'], undefined, 1],
    ])
    assert.deepEqual(m.danglingLinks, { total: 0, byFile: {} })
    const readme = readFileSync(join(target, 'README.md'), 'utf8')
    assert.ok(readme.includes('| [混合](docs/ARCHITECTURE.md) · 证据 | 保留 |'), readme)
    assert.ok(readme.includes('见 证据。'), readme)
    const readmeEn = readFileSync(join(target, 'README.en.md'), 'utf8')
    assert.ok(!readmeEn.includes('oss-pre-public-audit'), readmeEn)
    assert.ok(readmeEn.includes('| [Architecture](docs/ARCHITECTURE.md) | keep |') && readmeEn.includes('See evidence.'), readmeEn)
    assert.equal(readFileSync(join(target, 'docs/ARCHITECTURE.md'), 'utf8'), '# A\n\n录屏\n')
    for (const p of ['evidence', 'run.log', 'docs/oss-pre-public-audit.md', 'acp-probe/out']) assert.ok(!existsSync(join(target, p)), p)
    const manifestText = readFileSync(join(target, MANIFEST), 'utf8')
    assert.ok(!manifestText.includes(root), 'manifest carries no absolute path')

    // Re-export of the same commit is byte-identical (no timestamps, no paths).
    const again = join(root, 'again')
    writeExport(again, buildExport(repo))
    assert.equal(readFileSync(join(again, MANIFEST), 'utf8'), manifestText)

    gitIn(target, 'init', '-q')
    gitIn(target, 'add', '-A')
    gitIn(target, 'commit', '-q', '-m', 'baseline')
    assert.deepEqual(verifyExport(target, repo).problems, [])
    assert.equal(verifyExport(target, repo).committedBlobs, 7)

    writeFileSync(join(target, 'src/x.mjs'), 'export const x = 2\n')
    writeFileSync(join(target, 'stray.txt'), 'not exported\n')
    gitIn(target, 'add', '-A')
    gitIn(target, 'commit', '-q', '-m', 'tamper')
    const { problems } = verifyExport(target, repo)
    assert.ok(problems.includes('differs: src/x.mjs'), problems.join('\n'))
    assert.ok(problems.includes('not in manifest: stray.txt'), problems.join('\n'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#72 unlinkExcluded keeps external, anchor-only and retained links', () => {
  const isEx = t => t.startsWith('evidence/')
  const src = '[a](../evidence/x.md) [b](https://e.invalid/evidence/x) [c](#evidence) [d](ok.md#evidence) ![e](../evidence/p.png "t")'
  assert.deepEqual(unlinkExcluded('docs/f.md', src, isEx), { text: 'a [b](https://e.invalid/evidence/x) [c](#evidence) [d](ok.md#evidence) e', unlinked: 2 })
})

test('#72 CLI refuses a target inside the repo or a non-empty target (exit 2)', () => {
  const { root, repo } = fixtureRepo()
  try {
    const run = (...args) => {
      try {
        execFileSync(process.execPath, [SCRIPT, ...args, '--repo', repo], { encoding: 'utf8', stdio: 'pipe' })
        return 0
      } catch (e) {
        return e.status
      }
    }
    assert.equal(run(join(repo, 'inside')), 2)
    assert.equal(run(join(repo, 'missing', 'deeper')), 2)
    mkdirSync(join(root, 'busy'))
    writeFileSync(join(root, 'busy', 'f'), 'x')
    assert.equal(run(join(root, 'busy')), 2)
    assert.equal(run(join(root, 'fresh')), 0)
    assert.ok(existsSync(join(root, 'fresh', MANIFEST)))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// #152 官网源码只留本机：site/** 与读取它的官网专用测试、素材脚本、技能和探针一起排除出公开树。
const SITE_REASON = '官网源码只保留本机，不随公开树发布'
// Current members of the site-tooling rule in this repo (sorted, as the manifest lists them).
const SITE_TOOLING_NOW = [
  '.agents/skills/site-assets/SKILL.md', '.agents/tools/site-perf-probe', 'scripts/site-assets.json', 'scripts/site-assets.mjs',
  'test/site-render.test.mjs', 'test/site.test.mjs',
]
const isSiteOnly = p => p.startsWith('site/') || SITE_TOOLING_NOW.includes(p) || p.startsWith('.agents/skills/site-assets/')
// A retained file still depends on the site when a line names a site/ path, the bare string 'site', or a site-only file.
// Code and config files skip comment-only lines (a comment cannot break a run); Markdown counts every line, after the
// export's link transforms. The exporter, the verify script and this test name those paths as data.
const NAMES_SITE_AS_DATA = new Set(['scripts/export-public-tree.mjs', 'scripts/verify-public-tree.sh', 'test/export-public-tree.test.mjs'])
const SITE_REF = /(?:^|[^\w.-])site\/|['"`]site['"`]|site\.test\.mjs|site-render\.test\.mjs|site-assets|site-perf-probe/
const SCANNED = /\.(?:md|mjs|js|jsx|cjs|json|sh|ya?ml|css|html)$|^\.agents\/tools\/[^/]+$/
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#)/
function siteReferences(paths, read) {
  const hits = []
  for (const p of paths) {
    if (NAMES_SITE_AS_DATA.has(p) || !SCANNED.test(p)) continue
    const markdown = p.endsWith('.md')
    read(p).split('\n').forEach((line, i) => {
      if (!markdown && COMMENT_LINE.test(line)) return
      if (SITE_REF.test(line)) hits.push(`${p}:${i + 1}: ${line.trim().slice(0, 120)}`)
    })
  }
  return hits
}

test('#152 classify: site/** and the site-only tooling are excluded after the #72 rules; look-alikes stay', () => {
  assert.deepEqual(EXCLUDE_RULES.map(r => r.id), ['evidence', 'local-runtime', 'internal-audit', 'acp-probe-captures', 'site', 'site-tooling', 'release-tooling'])
  assert.equal(EXCLUDE_RULES.find(r => r.id === 'site').reason, SITE_REASON)
  const e = (path, mode = '100644') => ({ path, mode, type: 'blob', sha: '0'.repeat(40) })
  const lookAlikes = [
    'site.md', 'docs/site/a.md', 'website/index.html', 'test/site-other.test.mjs', 'scripts/readme-shots.mjs',
    '.agents/skills/site-assets-old/SKILL.md', '.agents/tools/site-perf-probe-v2',
  ]
  const { exported, excluded } = classify([
    e('site/index.html'), e('site/assets/board-800.avif'), e('site/x.log'),
    ...SITE_TOOLING_NOW.map(p => e(p, p.startsWith('.agents/tools/') ? '100755' : '100644')),
    e('.agents/skills/site-assets/references/notes.md'),
    ...lookAlikes.map(p => e(p)),
  ], { ignored: new Set(['site/x.log']) })
  assert.deepEqual(exported.map(x => x.path), lookAlikes)
  // First match wins: a tracked-but-ignored file under site/ is counted by the site rule, not by gitignored.
  assert.deepEqual(excluded.get('site').paths, ['site/index.html', 'site/assets/board-800.avif', 'site/x.log'])
  assert.deepEqual(excluded.get('gitignored').paths, [])
  assert.deepEqual(excluded.get('site-tooling').paths, [...SITE_TOOLING_NOW, '.agents/skills/site-assets/references/notes.md'])
  assert.equal(excluded.get('site').listPaths, false, 'the public manifest counts site/ files without naming them')
  assert.equal(excluded.get('site-tooling').listPaths, true)
})

test('#152 export: site/ leaves the tree, links to it become text, counts balance and verify passes', () => {
  const { root, repo } = fixtureRepo({
    'README.md': [
      '| 文档 | 用途 |', '| --- | --- |',
      '| [架构](docs/ARCHITECTURE.md) | 保留 |',
      '| [官网源码](site/) | 去掉 |',
      '| [官网素材](scripts/site-assets.json) · [技能](.agents/skills/site-assets/SKILL.md) | 去掉 |',
      '', '官网见 [首页](site/index.html#hero)。', '',
    ].join('\n'),
    'docs/ARCHITECTURE.md': '# A\n\n![官网](../site/assets/logo.svg) [技能目录](../.agents/skills/site-assets/)\n',
    'site/index.html': '<!doctype html>\n',
    'site/assets/logo.svg': '<svg/>\n',
    'site/app.js': '/* offline demo */\n',
    'site/styles.css': '.player { display: grid }\n',
    'evidence/k289-visual/after-390x844-light.png': 'local only',
    'evidence/k289-site/perf-before.json': '{}\n',
    'test/site.test.mjs': "const site = new URL('../site/', import.meta.url)\n",
    'test/site-render.test.mjs': "const site = new URL('../site/', import.meta.url)\n",
    'scripts/site-assets.mjs': '// pipeline\n',
    'scripts/site-assets.json': '{}\n',
    '.agents/skills/site-assets/SKILL.md': '---\nname: site-assets\n---\n',
    '.agents/tools/site-perf-probe': '#!/bin/sh\n',
    'scripts/readme-shots.mjs': '// seed is reused by scripts/site-assets.mjs\nexport const seed = 1\n',
    'src/x.mjs': 'export const x = 1\n',
  })
  try {
    const target = join(root, 'out')
    const result = buildExport(repo)
    writeExport(target, result)
    const m = result.manifest
    assert.deepEqual(m.counts, { sourceBlobs: 16, exportedBlobs: 4, excludedBlobs: 12, transformedFiles: 2 })
    assert.deepEqual(m.files.map(f => f.path), ['README.md', 'docs/ARCHITECTURE.md', 'scripts/readme-shots.mjs', 'src/x.mjs'])
    assert.equal(m.excluded.site.reason, SITE_REASON)
    assert.equal(m.excluded.site.count, 4)
    assert.equal(m.excluded.evidence.count, 2)
    assert.equal(m.excluded.evidence.paths, undefined)
    assert.equal(m.excluded.site.paths, undefined, 'site paths are counted, not listed')
    assert.deepEqual(m.excluded['site-tooling'].paths, SITE_TOOLING_NOW)
    assert.deepEqual(m.transforms.map(t => [t.path, t.rules, t.droppedLines, t.unlinked]), [
      ['README.md', ['drop-table-rows-linking-excluded', 'unlink-excluded-targets'], [4, 5], 1],
      ['docs/ARCHITECTURE.md', ['unlink-excluded-targets'], undefined, 2],
    ])
    assert.deepEqual(m.danglingLinks, { total: 0, byFile: {} })
    // A comment naming a site-only file is a mention, not a link: reported, left as is.
    assert.deepEqual(m.mentionsOfExcludedFiles, { 'scripts/site-assets.mjs': ['scripts/readme-shots.mjs'] })
    assert.equal(readFileSync(join(target, 'README.md'), 'utf8'), '| 文档 | 用途 |\n| --- | --- |\n| [架构](docs/ARCHITECTURE.md) | 保留 |\n\n官网见 首页。\n')
    assert.equal(readFileSync(join(target, 'docs/ARCHITECTURE.md'), 'utf8'), '# A\n\n官网 技能目录\n')
    for (const p of ['site', 'evidence', '.agents', ...SITE_TOOLING_NOW]) assert.ok(!existsSync(join(target, p)), p)

    gitIn(target, 'init', '-q')
    gitIn(target, 'add', '-A')
    gitIn(target, 'commit', '-q', '-m', 'baseline')
    const v = verifyExport(target, repo)
    assert.deepEqual(v.problems, [])
    assert.equal(v.committedBlobs, 5)
    assert.deepEqual(siteReferences(m.files.map(f => f.path), p => readFileSync(join(target, p), 'utf8')), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#152 real tree: site/** and the site-only tooling stay out; nothing retained reads or links them', () => {
  if (existsSync(join(ROOT, MANIFEST))) {
    // Inside an exported public tree: the files are already gone, so check what was shipped.
    const m = JSON.parse(readFileSync(join(ROOT, MANIFEST), 'utf8'))
    assert.equal(m.excluded.site?.reason, SITE_REASON)
    const paths = m.files.map(f => f.path)
    assert.deepEqual(paths.filter(isSiteOnly), [])
    assert.ok(!existsSync(join(ROOT, 'site')), 'site/ must not exist in the public tree')
    assert.deepEqual(siteReferences(paths, p => readFileSync(join(ROOT, p), 'utf8')), [])
    return
  }
  const headSite = lsTree(ROOT, 'HEAD').filter(e => e.path.startsWith('site/')).length
  assert.ok(headSite > 0, 'the dev repo keeps site/')
  const { manifest: m, files } = buildExport(ROOT)
  assert.equal(m.excluded.site?.reason, SITE_REASON)
  assert.equal(m.excluded.site.count, headSite)
  assert.equal(m.excluded.site.paths, undefined)
  assert.deepEqual(m.excluded['site-tooling']?.paths, SITE_TOOLING_NOW)
  assert.deepEqual(m.files.map(f => f.path).filter(isSiteOnly), [])
  assert.deepEqual(m.danglingLinks, { total: 0, byFile: {} })
  const content = new Map(files.map(f => [f.path, f.content]))
  assert.deepEqual(siteReferences([...content.keys()], p => content.get(p).toString('utf8')), [])
})

test('#152 verify-public-tree.sh asserts site/ and the site-only tooling are absent from the export', () => {
  const line = readFileSync(join(ROOT, 'scripts', 'verify-public-tree.sh'), 'utf8').split('\n')
    .find(l => l.startsWith('step internal-absent assert_absent '))
  const args = line.trim().split(/\s+/).slice(3)
  for (const p of ['site', ...SITE_TOOLING_NOW.map(p => p.replace(/\/SKILL\.md$/, ''))]) assert.ok(args.includes(p), `${p} not in: ${line}`)
})

// #383 维护者专用的公开发布脚本和它的测试只留开发仓。
test('#383 classify: exactly the release tooling is excluded and listed; look-alikes stay', () => {
  const lookAlikes = ['scripts/publish-public-release.mjs.md', 'scripts/deploy-release.mjs', 'test/public-release-gate-other.test.mjs', 'docs/publish-public-release.mjs']
  const { exported, excluded } = classify([...RELEASE_TOOLING, ...lookAlikes].map(path => ({ path, mode: '100644', type: 'blob', sha: '0'.repeat(40) })))
  assert.deepEqual(exported.map(x => x.path), lookAlikes)
  assert.deepEqual(excluded.get('release-tooling').paths, ['scripts/publish-public-release.mjs', 'test/public-release-gate.test.mjs'])
  assert.equal(excluded.get('release-tooling').listPaths, true)
})

test('#383 real tree: the release tooling stays out, and only the export and verify scripts name it', () => {
  const inPublicTree = existsSync(join(ROOT, MANIFEST))
  const m = inPublicTree ? JSON.parse(readFileSync(join(ROOT, MANIFEST), 'utf8')) : buildExport(ROOT).manifest
  assert.deepEqual(m.excluded['release-tooling']?.paths, [...RELEASE_TOOLING])
  assert.deepEqual(m.files.filter(f => RELEASE_TOOLING.includes(f.path)), [])
  for (const p of RELEASE_TOOLING) {
    assert.equal(existsSync(join(ROOT, p)), !inPublicTree, p)
    assert.deepEqual(m.mentionsOfExcludedFiles[p].filter(f => !NAMES_SITE_AS_DATA.has(f)), [], p)
  }
})

test('#383 verify-public-tree.sh asserts the release tooling is absent from the export', () => {
  const line = readFileSync(join(ROOT, 'scripts', 'verify-public-tree.sh'), 'utf8').split('\n')
    .find(l => l.startsWith('step internal-absent assert_absent '))
  for (const p of RELEASE_TOOLING) assert.ok(line.split(/\s+/).includes(p), `${p} not in: ${line}`)
})

/**
 * The real verify-public-tree.sh and exporter on a tiny repo. npm and gitleaks are stubs on PATH, and the scripts that its
 * steps start are stand-ins that write down which of the variables in question they were given.
 */
function verifyBox(t) {
  const { root } = tempDir(t, 'ic-k383-verify-')
  const at = (...parts) => join(root, ...parts)
  const PROBE = `import { appendFileSync } from 'node:fs'
import { basename } from 'node:path'
const [, file, ...args] = process.argv
const given = Object.keys(process.env).filter(k => /^(?:CLAUDE|ANTHROPIC|CODEX_PATH$|PRIVACY_DENYLIST$)/.test(k)).sort()
appendFileSync(new URL('probe.log', import.meta.url), [process.env.STUB || basename(file), ...args, '[' + given + ']'].join(' ') + '\\n')
`
  const standIn = 'await import(process.env.PROBE)\n'
  const gate = createFileGate(root, 'npm')
  for (const [path, text, mode = 0o644] of [
    [join('repo', 'scripts', 'verify-public-tree.sh'), readFileSync(join(ROOT, 'scripts', 'verify-public-tree.sh'))],
    [join('repo', 'scripts', 'export-public-tree.mjs'), readFileSync(SCRIPT)],
    [join('repo', 'scripts', 'privacy-scan.mjs'), standIn],
    [join('repo', 'scripts', 'redact-evidence.mjs'), standIn],
    [join('repo', 'main.mjs'), 'export {}\n'],
    [join('repo', 'frontend', 'build.mjs'), standIn],
    [join('repo', '.gitignore'), 'node_modules/\n'],
    [join('repo', '.gitleaks.toml'), 'title = "none"\n'],
    ['probe.mjs', PROBE],
    ['denylist', 'secret-name\n'],
    [join('bin', 'gitleaks'), '#!/bin/sh\nexit 0\n', 0o755],
    [join('bin', 'npm'), `#!/bin/sh
STUB=npm node "$PROBE" "$@"
case "$NPM_MODE" in fail) exit 1 ;; wait) ;; *) exit 0 ;; esac
${gate.shWait()}
`, 0o755],
  ]) {
    mkdirSync(dirname(at(path)), { recursive: true })
    writeFileSync(at(path), text, { mode })
  }
  mkdirSync(at('repo', 'frontend', 'node_modules'))
  mkdirSync(at('tmp'))
  gitIn(root, 'init', '-q', at('repo'))
  gitIn(at('repo'), 'add', '-A')
  gitIn(at('repo'), 'commit', '-q', '-m', 'fixture')
  return {
    gate,
    probes: () => readFileSync(at('probe.log'), 'utf8').trim().split('\n'),
    leftovers: () => readdirSync(at('tmp')).filter(n => n.startsWith('ic-public-tree.')),
    start: (args = [], env = {}) => {
      rmSync(at('probe.log'), { force: true })
      // A process group of its own, so that a signal can reach the script and its current step like Ctrl-C does.
      const child = spawn('bash', [at('repo', 'scripts', 'verify-public-tree.sh'), '--logs', at('logs'), ...args], {
        detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env, PATH: [at('bin'), dirname(process.execPath), process.env.PATH].join(delimiter), TMPDIR: at('tmp'), PROBE: at('probe.mjs'),
          NODE_OPTIONS: '', PRIVACY_DENYLIST: '', NPM_MODE: '',
          CLAUDECODE: '1', CLAUDE_CODE_EXECUTABLE: '/opt/claude', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', CODEX_PATH: '/opt/codex', ...env,
        },
      })
      let out = ''
      for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', d => { out += d })
      return { child, done: new Promise(resolve => child.on('close', code => resolve({ code, out }))) }
    },
    denylist: at('denylist'),
  }
}

test('#383 verify-public-tree.sh: no step sees session variables, only privacy-scan sees the denylist, nothing is left', async t => {
  const box = verifyBox(t)
  const { code, out } = await box.start([], { PRIVACY_DENYLIST: box.denylist }).done
  assert.equal(code, 0, out)
  assert.match(out, /^RESULT: all steps passed$/m)
  assert.deepEqual(box.probes(), [
    'build.mjs []', 'npm test []', 'privacy-scan.mjs --all [PRIVACY_DENYLIST]', 'privacy-scan.mjs --all --no-denylist []',
    'redact-evidence.mjs --dir test/fixtures/recorded []',
  ])
  assert.deepEqual(box.leftovers(), [])
})

test('#383 verify-public-tree.sh: a failed step still ends in exit 1 and a deleted temp dir; --keep keeps it', async t => {
  const box = verifyBox(t)
  const failed = await box.start([], { NPM_MODE: 'fail' }).done
  assert.equal(failed.code, 1, failed.out)
  assert.match(failed.out, /^RESULT: 1 step\(s\) failed$/m)
  assert.deepEqual(box.leftovers(), [])
  const kept = await box.start(['--keep']).done
  assert.equal(kept.code, 0, kept.out)
  assert.equal(box.leftovers().length, 1)
})

test('#383 verify-public-tree.sh: interrupted in the middle of a step, it deletes its temp dir', async t => {
  const box = verifyBox(t)
  const { child, done } = box.start([], { NPM_MODE: 'wait' })
  try {
    await box.gate.waitReady()
    assert.equal(box.leftovers().length, 1)
    process.kill(-child.pid, 'SIGTERM')
    const { code, out } = await done
    assert.equal(code, 143, out)
    assert.deepEqual(box.leftovers(), [])
  } finally {
    box.gate.release()
  }
})
