// @tier integration
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')
const script = join(repo, 'scripts', 'redact-evidence.mjs')
const run = (cwd, ...args) => spawnSync(process.execPath, [script, '--json', ...args], { cwd, encoding: 'utf8' })

// The public tree ships without evidence/ (docs/oss-pre-public-audit.md); there is nothing to scan there.
test('committed evidence/ has no unredacted credentials', { skip: !existsSync(join(repo, 'evidence')) && 'evidence/ not in this checkout' }, () => {
  const r = run(repo)
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(JSON.parse(r.stdout).summary.unredacted, 0)
})

test('redaction rules: MCP token, memory token, non-fixture bearer; fixtures kept; line count unchanged', () => {
  const dir = makeTempRoot('ic-redact-')
  try {
    mkdirSync(join(dir, 'acp-probe'))
    writeFileSync(join(dir, 'acp-probe', 'p.mjs'), "const h = 'Bearer tok-S1'\n")
    mkdirSync(join(dir, 'evidence'))
    const tokA = 'mcp_' + 'a1'.repeat(18)
    const lines = [
      JSON.stringify({ url: `http://127.0.0.1:1/mcp/${tokA}` }),
      JSON.stringify({ token: 'mcp_' + 'b2c3d4' + '…', memory: 'mct.abcdefgh1234' }),
      JSON.stringify({ h: 'Bearer tok-S1', g: 'Bearer realSecret99' }),
      JSON.stringify({ again: `${tokA}` }),
    ]
    const f = join(dir, 'evidence', 'x.jsonl')
    writeFileSync(f, lines.join('\n') + '\n')
    assert.equal(run(dir).status, 1, 'scan must fail while tokens are present')
    assert.equal(run(dir, '--write').status, 0)
    const out = readFileSync(f, 'utf8')
    assert.equal(out.split('\n').length, lines.length + 1)
    assert.ok(!out.includes(tokA) && !out.includes('b2c3d4') && !out.includes('abcdefgh1234') && !out.includes('realSecret99'))
    assert.match(out, /mcp_<redacted:S1>[\s\S]*mcp_<redacted:S2>[\s\S]*mcp_<redacted:S1>/)
    assert.ok(out.includes('mct.<redacted>') && out.includes('Bearer tok-S1') && out.includes('Bearer <redacted:B1>'))
    for (const l of out.trim().split('\n')) JSON.parse(l)
    const again = run(dir)
    assert.equal(again.status, 0)
    assert.equal(JSON.parse(again.stdout).summary.unredacted, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
