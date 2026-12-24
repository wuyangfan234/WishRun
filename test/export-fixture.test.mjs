// @tier unit
// scripts/export-fixture.mjs: evidence -> test/fixtures/** copy with private values replaced, line count kept.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { exportFixture, sanitizeText } from '../scripts/export-fixture.mjs'
import { scanText } from '../scripts/privacy-scan.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const j = (...parts) => parts.join('')
const RECORDED = fileURLToPath(new URL('./fixtures/recorded/', import.meta.url))

test('export-fixture: replaces home paths, entity ids, aliases, legacy names and LAN addresses as substrings only', () => {
  const legacy = j('ek', 'ko')
  const line = JSON.stringify({
    cwd: j('/Us', 'ers/zed/.hermes-web-ui/plugins/global/plugin-data/', legacy, '-to', 'do/worktrees/proj-', '9f8e7d6c', '-253'),
    model: j('cus', 'tom:zed-gw:zed-gw/vendor/model-x'),
    env: [{ name: j('EK', 'KO_MCP_TOKEN'), value: 'tok-S1' }],
    host: j('192', '.168.', '7.9:47100'),
  })
  const { text, aliases } = sanitizeText(line + '\n')
  assert.equal(aliases, 1)
  assert.equal(text.split('\n').length, 2)
  const o = JSON.parse(text.split('\n')[0])
  assert.equal(o.cwd, '/Users/example/.hermes-web-ui/plugins/global/plugin-data/legacy-plugin/worktrees/proj-00000000-253')
  assert.equal(o.model, 'custom:example-1:example-1/vendor/model-x', 'bare alias gets the same placeholder')
  assert.equal(o.env[0].name, 'PROBE_MCP_TOKEN')
  assert.equal(o.host, '192.168.0.9:47100')
  assert.deepEqual(scanText(text), [])
})

test('export-fixture: long command inventories are trimmed, short ones kept byte-for-byte', () => {
  const frame = n => JSON.stringify({ dir: 'agent->client', frame: { method: 'session/update', params: { update: {
    sessionUpdate: 'available_commands_update', availableCommands: Array.from({ length: n }, (_, i) => ({ name: `c${i}`, description: 'd' })),
  } } } })
  const short = frame(3)
  assert.equal(sanitizeText(short).text, short)
  const cmds = JSON.parse(sanitizeText(frame(9)).text).frame.params.update.availableCommands
  assert.deepEqual(cmds.map(c => c.name), ['c0', 'c1', 'c2', 'trimmed-in-fixture'])
  assert.match(cmds[3].description, /^6 more commands/)
})

test('export-fixture: refuses to write when a secret-shaped value survives', () => {
  const dir = makeTempRoot('ic-export-fixture-')
  try {
    const src = join(dir, 'in.jsonl')
    writeFileSync(src, JSON.stringify({ key: j('s', 'k-', 'A1b2C3d4E5f6G7h8I9j0K1l2M3') }) + '\n')
    assert.throws(() => exportFixture(src, join(dir, 'out.jsonl'), { root: dir }), /refusing to write/)
    assert.equal(existsSync(join(dir, 'out.jsonl')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('export-fixture: refuses to write when sanitizing changes the line count or breaks a JSON line', () => {
  const dir = makeTempRoot('ic-export-fixture-')
  try {
    const src = join(dir, 'in.jsonl')
    writeFileSync(src, JSON.stringify({ a: 1 }) + '\n' + JSON.stringify({ b: 2 }) + '\n')
    const out = join(dir, 'out.jsonl')
    const addLine = text => ({ text: text.replace('\n', '\n\n'), aliases: 0 })
    assert.throws(() => exportFixture(src, out, { root: dir, sanitize: addLine }), /line count changed/)
    const breakJson = text => ({ text: text.replace('{"b":2}', '{"b":'), aliases: 0 })
    assert.throws(() => exportFixture(src, out, { root: dir, sanitize: breakJson }), /JSON/)
    assert.equal(existsSync(out), false, 'nothing written on either failure')
    assert.equal(exportFixture(src, out, { root: dir }).lines, 2, 'the real sanitizer keeps both lines')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recorded fixtures: every file is valid JSON(L) and scans clean', () => {
  const walk = d => readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]))
  const files = walk(RECORDED)
  assert.ok(files.length >= 14, `recorded fixtures: ${files.length}`)
  for (const f of files) {
    const text = readFileSync(f, 'utf8')
    if (f.endsWith('.jsonl')) for (const l of text.split('\n').filter(Boolean)) JSON.parse(l)
    else JSON.parse(text)
    assert.deepEqual(scanText(text), [], f)
  }
})
