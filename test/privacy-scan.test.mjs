// @tier integration
// scripts/privacy-scan.mjs: shape rules, local denylist, not-public directories, and self-scan.
// Every positive fixture is a made-up value assembled from fragments, so this file scans clean itself.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RULES, parseDenylist, scanText, scanTree } from '../scripts/privacy-scan.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const j = (...parts) => parts.join('')
const SCRIPT = fileURLToPath(new URL('../scripts/privacy-scan.mjs', import.meta.url))
const rulesOf = text => scanText(text).map(h => h.rule)

test('privacy-scan: the scanner source and this test file scan clean (rules never match themselves)', () => {
  for (const file of [SCRIPT, fileURLToPath(import.meta.url)]) {
    assert.deepEqual(scanText(readFileSync(file, 'utf8')), [], file)
  }
})

test('privacy-scan: home-directory paths are flagged, obvious placeholders pass', () => {
  assert.deepEqual(rulesOf(j('/Us', 'ers/zed/projects/app')), ['home-path'])
  assert.deepEqual(rulesOf(j('/ho', 'me/zed/.ssh')), ['home-path'])
  assert.deepEqual(rulesOf(j('/Us', 'ers/.../projects')), ['home-path'], 'an elided user name is still a real-looking path')
  assert.deepEqual(rulesOf('/Users/example/projects/app and /Users/alice/a.png and /home/demo/x'), [])
  assert.deepEqual(rulesOf('/tmp/ic-scan/a.txt ~/projects/app /usr/local/bin'), [])
})

test('privacy-scan: private IPv4 addresses are flagged, .0. examples, CIDR notation and public ranges pass', () => {
  assert.deepEqual(rulesOf(j('http://192', '.168.', '7.9:47100')), ['private-ipv4'])
  assert.deepEqual(rulesOf(j('10.', '3.2.1')), ['private-ipv4'])
  assert.deepEqual(rulesOf(j('172.', '20.4.4')), ['private-ipv4'])
  assert.deepEqual(rulesOf(j('100.', '88.1.5')), ['private-ipv4'], 'CGNAT / tailnet range')
  assert.deepEqual(rulesOf('192.168.0.10 10.0.0.2 172.16.0.5 100.64.0.7 169.254.0.1'), [])
  assert.deepEqual(rulesOf('10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16'), [])
  assert.deepEqual(rulesOf('127.0.0.1 203.0.113.9 8.8.8.8 version 1.2.3.4 999.168.1.1'), [])
})

test('privacy-scan: custom provider aliases other than public/example names are flagged', () => {
  assert.deepEqual(rulesOf(j('cus', 'tom:zed-gw:factory/model-x')), ['provider-alias'])
  assert.deepEqual(rulesOf('custom:example:factory/model-x custom:demo-gw custom:acme custom:openrouter'), [])
})

test('privacy-scan: real-looking entity ids are flagged; 00000000 placeholders and near misses pass', () => {
  for (const prefix of ['proj', 'agent', 'reviewer', 'chief', 'td', 'topic', 'mem', 'doc', 'kernel']) {
    assert.deepEqual(rulesOf(j(prefix, '-', 'deadbeef')), ['entity-id'], prefix)
    assert.deepEqual(rulesOf(j(prefix, '-', '00000000')), [], `${prefix} placeholder`)
  }
  assert.deepEqual(rulesOf(j('proj-', '9f8e7d6c', '-252')), ['entity-id'], 'worktree suffix does not hide the id')
  assert.deepEqual(rulesOf('proj-1-1 proj-a agent-builder topic-topic-x chief-1 sha-deadbeef proj-0123456789'), [])
})

test('privacy-scan: predecessor project / platform names and env prefixes are flagged, look-alikes pass', () => {
  const legacy = j('Ek', 'ko')
  assert.deepEqual(rulesOf(j(legacy, ' To', 'Do')), ['legacy-project'])
  assert.deepEqual(rulesOf(j(legacy.toLowerCase(), '-to', 'do/proj-1-1')), ['legacy-project'])
  assert.deepEqual(rulesOf(j(legacy.toLowerCase(), '_to', 'do__')), ['legacy-project'])
  assert.deepEqual(rulesOf(j(legacy, ' Stu', 'dio')), ['legacy-platform'])
  assert.deepEqual(rulesOf(j('GET /api/', 'stu', 'dio/x')), ['legacy-platform-api'])
  assert.deepEqual(rulesOf(j('EK', 'KO_MCP_TOKEN')), ['legacy-env'])
  assert.deepEqual(rulesOf(j(legacy.toLowerCase(), '/x')), ['legacy-name'])
  assert.deepEqual(rulesOf('gecko Visual Studio Android Studio studio portfolio'), [])
})

test('privacy-scan: personal mailbox domains are flagged, example domains pass', () => {
  assert.deepEqual(rulesOf(j('zed.lin', '@', 'gm', 'ail.com')), ['personal-email'])
  assert.deepEqual(rulesOf(j('12345', '@', 'q', 'q.com')), ['personal-email'])
  assert.deepEqual(rulesOf('alice@example.com security@example.org git@github.com'), [])
})

test('privacy-scan: high-entropy secret shapes are flagged and masked; obvious placeholders pass', () => {
  const sk = j('s', 'k-', 'A1b2C3d4E5f6G7h8I9j0K1l2M3')
  const hits = scanText(`key=${sk}`)
  assert.deepEqual(hits.map(h => h.rule), ['secret-openai'])
  assert.equal(hits[0].match.includes(sk.slice(3)), false, 'secret value never echoed')
  assert.deepEqual(rulesOf(j('gh', 'p_', 'a1B2'.repeat(9))), ['secret-github'])
  assert.deepEqual(rulesOf(j('AK', 'IA', 'Z9Y8X7W6V5U4T3S2')), ['secret-aws'])
  assert.deepEqual(rulesOf(j('-----BEG', 'IN OPENSSH PRIV', 'ATE KEY-----')), ['secret-private-key'])
  assert.deepEqual(rulesOf(`sk-123...cdef sk-${'x'.repeat(30)} sk-proj-synthetic-fixture-value sk-...`), [])
})

test('privacy-scan: denylist literals and regexes match case-insensitively, are masked, and skip comments', () => {
  const rules = parseDenylist(['# comment', '', 'ZedCorp', 're:zed-(gw|relay)', 'node7  # trailing comment'].join('\n'))
  assert.equal(rules.length, 3)
  const hits = scanText('see zedcorp, ZED-RELAY and node7; node77 is someone else', { rules: [...RULES, ...rules] })
  assert.deepEqual(hits.map(h => h.rule), ['denylist', 'denylist', 'denylist'])
  for (const h of hits) assert.match(h.match, /^..…\(\d+\)$/, 'denylist values are masked')
})

test('privacy-scan CLI: tracked files are scanned (content + path), not-public dirs are counted but skipped, denylist output masked', () => {
  const root = makeTempRoot('ic-privacy-scan-')
  try {
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' })
    git('init', '-q')
    writeFileSync(join(root, 'clean.md'), 'nothing to see: /Users/example/app 10.0.0.2\n')
    mkdirSync(join(root, 'evidence'))
    writeFileSync(join(root, 'evidence', 'frames.jsonl'), j('{"cwd":"/Us', 'ers/zed/x"}\n'))
    const deny = join(root, 'deny.txt')
    writeFileSync(deny, 'zedcorp\n')
    const env = { ...process.env, PRIVACY_DENYLIST: deny }
    const run = (...args) => spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], { encoding: 'utf8', env })

    git('add', 'clean.md', 'evidence/frames.jsonl')
    let r = run('--all', '--json')
    assert.equal(r.status, 0, r.stdout + r.stderr)
    let out = JSON.parse(r.stdout)
    assert.equal(out.summary.hits, 0)
    assert.deepEqual(out.summary.notPublic, { 'evidence/': 1 })

    r = run('--all', '--json', '--include-evidence')
    assert.equal(r.status, 1)
    out = JSON.parse(r.stdout)
    assert.deepEqual(out.hits.map(h => [h.file, h.rule, h.notPublic]), [['evidence/frames.jsonl', 'home-path', true]])

    writeFileSync(join(root, j('notes-', 'ek', 'ko.md')), 'ZedCorp internal\n')
    r = run('--all')
    assert.equal(r.status, 1)
    assert.match(r.stdout, /\(path\)\tlegacy-name/)
    assert.match(r.stdout, /:1:1\tdenylist\tZe…\(7\)/)
    assert.equal(r.stdout.includes('ZedCorp'), false, 'denylist value never printed')

    r = spawnSync(process.execPath, [SCRIPT, '--stdin', '--name', 'x.md', '--no-denylist'], { input: j('ping 192', '.168.', '7.9\n'), encoding: 'utf8' })
    assert.equal(r.status, 1)
    assert.match(r.stdout, /^x\.md:1:6\tprivate-ipv4\t/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Gate: the public surface of THIS checkout scans clean. Shape rules always run; a local denylist (`.privacy-denylist`
// in the repo root, PRIVACY_DENYLIST, or ~/.infinite-code/privacy-denylist) is added automatically when present, so CI
// runs shape rules only and a maintainer's machine also checks the real names. evidence/ is not public (count only).
const REPO = fileURLToPath(new URL('..', import.meta.url))
const describeHits = hits => hits.slice(0, 20).map(h => `${h.file}${h.where === 'path' ? ' (path)' : `:${h.line}:${h.col}`} ${h.rule} ${h.match}`).join('\n')

test('privacy-scan gate: the repository public surface has 0 hits', () => {
  const res = scanTree(REPO, { all: true })
  assert.ok(res.scanned > 100, `scanned ${res.scanned} files`)
  assert.deepEqual(res.hits, [], `public-surface privacy hits (denylist: ${res.denylist || 'none'}):\n${describeHits(res.hits)}`)
})

test('privacy-scan gate: goes red when a merge brings back an elided home path or a denylisted project name', () => {
  // Same shape as the two regressions that came in from parallel cards: a `/Users/<elided>/...` input placeholder and
  // a real internal project name inside a test string. Build a git checkout of a clean file, then add each.
  const root = makeTempRoot('ic-privacy-gate-')
  try {
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' })
    git('init', '-q')
    mkdirSync(join(root, 'frontend'))
    mkdirSync(join(root, 'test'))
    const modal = join(root, 'frontend', 'Modal.jsx')
    const title = join(root, 'test', 'title.test.mjs')
    writeFileSync(modal, '<input placeholder="/Users/example/projects/my-app" />\n')
    writeFileSync(title, "send('能不能优化一下北辰台任务中心的性能？')\n")
    writeFileSync(join(root, '.privacy-denylist'), 'zedcorp\n')
    git('add', '-A')
    const env = { HOME: root, INFINITE_CODE_HOME: join(root, 'none') }
    assert.deepEqual(scanTree(root, { all: true, env }).hits, [], 'clean before the merge')

    writeFileSync(modal, j('<input placeholder="/Us', 'ers/.../projects/my-app" />\n'))
    writeFileSync(title, "send('能不能优化一下 ZedCorp 任务中心的性能？')\n")
    const res = scanTree(root, { all: true, env })
    assert.deepEqual(res.hits.map(h => [h.file, h.rule]), [['frontend/Modal.jsx', 'home-path'], ['test/title.test.mjs', 'denylist']])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('privacy-scan: scanTree defaults to the scanned root denylist file and reports which one loaded', () => {
  const root = makeTempRoot('ic-privacy-scan-')
  try {
    writeFileSync(join(root, '.privacy-denylist'), 'zedcorp\n')
    writeFileSync(join(root, 'a.md'), 'ZEDCORP\n')
    const env = { HOME: root, INFINITE_CODE_HOME: join(root, 'none') }
    const res = scanTree(root, { all: true, env })
    assert.equal(res.denylist, join(root, '.privacy-denylist'))
    assert.deepEqual(res.hits.map(h => [h.file, h.rule]), [['a.md', 'denylist']], 'the denylist file itself is not scanned')
    assert.equal(scanTree(root, { all: true, env, denylist: false }).hits.length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
