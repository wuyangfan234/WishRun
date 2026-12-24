// @tier integration @area server
// K5 locks for the two fixes outside the seven contract faces: G15 (MCP tool-call budget) and G17 (credential
// redaction of the ACP frame log and harness stderr). G1/G3/G5 are locked in test/contracts/{stop,connect,events}.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createMcpBridge, CALL_TIMEOUT_MS } from '../src/mcp-bridge.mjs'
import { createAcpClient } from '../src/acp/client.mjs'
import { RUN_TIMEOUT_MS } from '../src/shared/limits.mjs'
import { redactText, hasSecret, MCP_TOKEN_RE } from '../src/shared/redact.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {} }
const tempDir = () => makeTempRoot('ic-k5-')
const callTool = (port, token, name) => fetch(`http://127.0.0.1:${port}/mcp/${token}`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
}).then(r => r.json())

test('G15: the MCP tool-call budget is the 120 s handle budget, from one constant; no 180 s literal left in src/', () => {
  assert.equal(CALL_TIMEOUT_MS, RUN_TIMEOUT_MS)
  assert.equal(CALL_TIMEOUT_MS, 120000)
  const walk = d => readdirSync(d).flatMap(n => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]))
  const hits = walk(fileURLToPath(new URL('../src', import.meta.url))).filter(f => /180000|180_000/.test(readFileSync(f, 'utf8')))
  assert.deepEqual(hits, [])
})

test('G15: a hung tool ends at the bridge budget with isError + TOOL_TIMEOUT text; a longer budget is clamped', async () => {
  const bridge = createMcpBridge({
    tools: new Map([['hang', { name: 'hang', execute: () => new Promise(() => {}) }]]),
    makeRun: identity => ({ identity }),
    log: quiet,
    callTimeoutMs: 80,
  })
  const { port } = await bridge.listen(0)
  try {
    const token = bridge.issueToken({ sessionId: 's1' })
    const started = Date.now()
    const res = await callTool(port, token, 'hang')
    assert.equal(res.result.isError, true)
    assert.match(res.result.content[0].text, /timed out after 80 ms/)
    assert.ok(Date.now() - started < 2000)
  } finally { await bridge.close() }
})

test('G15: the call also ends when the RunContext signal aborts (handle expiry), even with a long bridge budget', async () => {
  const bridge = createMcpBridge({
    tools: new Map([['hang', { name: 'hang', execute: () => new Promise(() => {}) }]]),
    // Stand-in for ctx.makeRun: its signal fires early, like AbortSignal.timeout(RUN_TIMEOUT_MS) would at 120 s.
    makeRun: identity => ({ identity, signal: AbortSignal.timeout(60) }),
    log: quiet,
    callTimeoutMs: 10 * 60 * 1000, // asks for 10 min; clamped to 120 s, and the signal wins first anyway
  })
  const { port } = await bridge.listen(0)
  try {
    const token = bridge.issueToken({ sessionId: 's1' })
    const started = Date.now()
    const res = await callTool(port, token, 'hang')
    assert.equal(res.result.isError, true)
    assert.match(res.result.content[0].text, /timed out after 120000 ms/, 'the reported budget is the clamped 120 s')
    assert.ok(Date.now() - started < 2000, 'ended by the run signal, not by a timer')
  } finally { await bridge.close() }
})

test('G17: redactText removes MCP / memory / bearer tokens and keeps everything else', () => {
  const tok = 'mcp_' + '0123456789abcdef'.repeat(2) + 'abcd'
  const raw = `{"url":"http://127.0.0.1:5/mcp/${tok}","short":"mcp_abcdef…","m":"mct.abcdefgh1234","h":"Bearer s3cr3t-Value"}`
  const out = redactText(raw)
  assert.ok(!out.includes(tok) && !out.includes('abcdef…') && !out.includes('abcdefgh1234') && !out.includes('s3cr3t'))
  assert.match(out, /\/mcp\/mcp_<redacted>"/)
  assert.ok(out.includes('mct.<redacted>') && out.includes('Bearer <redacted>'))
  assert.equal(hasSecret(raw), true)
  assert.equal(hasSecret(out), false)
  assert.equal(redactText(out), out, 'idempotent')
  JSON.parse(out)
})

// A real child process speaking line-delimited JSON-RPC: it answers session/new by echoing the MCP URL it was sent,
// and prints that URL on stderr — the two paths by which a token used to reach disk and the log.
const FAKE_AGENT = `
const rl = require('node:readline').createInterface({ input: process.stdin })
rl.on('line', line => {
  const f = JSON.parse(line)
  if (f.method === 'session/new') {
    const url = f.params.mcpServers[0].url
    process.stderr.write('connecting MCP ' + url + '\\n')
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: f.id, result: { sessionId: 'acp-1', echo: url } }) + '\\n')
  }
})`

test('G17: the ACP frame log on disk and the harness stderr log line carry no MCP token (real child process)', async () => {
  const dir = tempDir()
  const frameLog = join(dir, 'logs', 'acp-frames.jsonl')
  const warns = []
  const client = createAcpClient({
    command: process.execPath,
    args: ['-e', FAKE_AGENT],
    frameLog,
    log: { info() {}, error() {}, warn: (m, d) => warns.push({ m, d }) },
  })
  const token = 'mcp_' + 'feedface'.repeat(4) + 'beef'
  const url = `http://127.0.0.1:47199/mcp/${token}`
  try {
    await client.start()
    const result = await client.request('session/new', { cwd: dir, mcpServers: [{ type: 'http', name: 'infinite-code', url, headers: [] }] }, { timeoutMs: 5000 })
    assert.equal(result.echo, url, 'the agent still receives the real URL; only the disk copy is redacted')
    const deadline = Date.now() + 3000
    while (!warns.some(w => /agent stderr/.test(w.m)) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
  } finally { await client.dispose() }
  try {
    const onDisk = readFileSync(frameLog, 'utf8')
    const lines = onDisk.trim().split('\n').map(l => JSON.parse(l))
    assert.deepEqual(lines.map(l => l.dir), ['client->agent', 'agent->client'])
    assert.ok(!onDisk.includes(token) && !onDisk.includes('feedface'), 'no token bytes in the frame log')
    assert.equal((onDisk.match(MCP_TOKEN_RE) || []).length, 0)
    assert.equal((onDisk.match(/mcp_<redacted>/g) || []).length, 2, 'request and echoed response both redacted')
    if (process.platform !== 'win32') assert.equal(statSync(frameLog).mode & 0o777, 0o600, 'new frame log is owner-only')
    const stderrLine = warns.find(w => /agent stderr/.test(w.m))
    assert.ok(stderrLine, 'stderr was logged')
    assert.ok(!stderrLine.d.text.includes('feedface'))
    assert.match(stderrLine.d.text, /mcp_<redacted>/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
