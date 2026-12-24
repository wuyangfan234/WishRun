#!/usr/bin/env node
// G13 on the real engine: hermes acp is killed with SIGKILL between runs and during a run; the kernel must respawn
// it, restore the session (session/resume, mcpServers re-sent) and keep "one terminal per run".
//
// Usage: [INFINITE_CODE_ACP_MODE=dont_ask] node scripts/probe-g13-hermes.mjs [--out evidence/k6/20261209-k6-1-g13]
// Writes, from the live processes: frames.jsonl (ACP frames, redacted by src/acp/client.mjs), events.jsonl (plugin
// business events), summary.json, MANIFEST.json (sha256 of each file).
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHermesAcpAdapter } from '../src/adapters/hermes-acp.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createSessionRuntime, TERMINAL_PLUGIN_EVENTS } from '../src/session-runtime.mjs'
import { createLogger } from '../src/shared/logger.mjs'
import { redactText } from '../src/shared/redact.mjs'
import { makeRegisteredTemp } from '../src/shared/temp-registry.mjs'

const root = resolve(new URL('..', import.meta.url).pathname)
const argv = process.argv.slice(2)
const out = resolve(root, argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : 'evidence/k6/20261209-k6-1-g13')
mkdirSync(out, { recursive: true })
const frameLog = join(out, 'frames.jsonl')
const eventLog = join(out, 'events.jsonl')
for (const f of [frameLog, eventLog]) writeFileSync(f, '')
const startedAt = new Date().toISOString()
const log = createLogger({ prefix: 'g13' })
// #150: registered (this process as holder) so a killed run leaves a dir the hygiene sweep can reclaim.
const dataDir = makeRegisteredTemp('infinite-code-g13-', { base: process.env.TMPDIR || tmpdir(), worktree: root })

const bridge = createMcpBridge({ tools: new Map(), makeRun: identity => ({ identity }), log, serverName: 'infinite-code' })
const { port } = await bridge.listen(0, '127.0.0.1')
const adapter = createHermesAcpAdapter({
  command: process.env.INFINITE_CODE_HERMES_BIN || 'hermes', cwd: dataDir, log, frameLog,
  mode: process.env.INFINITE_CODE_ACP_MODE || undefined, // e.g. dont_ask: also exercises session/set_mode
  mcpListed: ({ sessionId, since, waitMs, signal }) => bridge.whenToolsListed(sessionId, since, waitMs, { signal }), // same wiring as main.mjs
})
const events = []
const runtime = createSessionRuntime({
  dataDir, adapter, log,
  emitPluginEvent: (type, data) => { events.push({ type, ...data }); appendFileSync(eventLog, redactText(JSON.stringify({ at: new Date().toISOString(), type, ...data })) + '\n') },
  mcpUrlFor: sid => `http://127.0.0.1:${port}/mcp/${bridge.issueToken({ sessionId: sid })}`,
})
const waitFor = async (fn, ms, label) => { const t = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t > ms) throw new Error(`timeout: ${label}`); await new Promise(r => setTimeout(r, 50)) } }
const terminals = id => events.filter(e => e.run_id === id && TERMINAL_PLUGIN_EVENTS.includes(e.type)).map(e => e.type)
const runAndWait = async (sid, text) => { const r = runtime.run(sid, text); await waitFor(() => terminals(r.run_id).length, 240000, text); return r.run_id }

const summary = { startedAt, mode: adapter.mode, steps: [] }
try {
  const session = runtime.createSession({ title: 'g13', cwd: dataDir })
  const run1 = await runAndWait(session.id, 'Reply with exactly: ONE')
  const pid1 = adapter.pid
  summary.steps.push({ step: 'run1', run_id: run1, terminals: terminals(run1), pid: pid1 })

  process.kill(pid1, 'SIGKILL')
  await waitFor(() => adapter.pid === null, 10000, 'client dropped after kill')
  summary.steps.push({ step: 'kill -9 between runs', pid: pid1, adapterPidAfter: adapter.pid })

  const run2 = await runAndWait(session.id, 'Reply with exactly: TWO')
  const pid2 = adapter.pid
  summary.steps.push({ step: 'run2', run_id: run2, terminals: terminals(run2), pid: pid2 })

  const hung = runtime.run(session.id, 'Count from 1 to 400, one number per line, no other text.')
  await waitFor(() => adapter.pid && events.length && readFileSync(frameLog, 'utf8').split('\n').filter(Boolean).slice(-1)[0]?.includes('agent_message_chunk'), 240000, 'run3 streaming')
  const pid3 = adapter.pid
  process.kill(pid3, 'SIGKILL')
  await waitFor(() => terminals(hung.run_id).length, 30000, 'run3 terminal')
  await new Promise(r => setTimeout(r, 1000))
  summary.steps.push({ step: 'kill -9 during run3', run_id: hung.run_id, terminals: terminals(hung.run_id), pid: pid3 })

  const run4 = await runAndWait(session.id, 'Reply with exactly: FOUR')
  summary.steps.push({ step: 'run4', run_id: run4, terminals: terminals(run4), pid: adapter.pid })

  const frames = readFileSync(frameLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  const sent = frames.filter(f => f.dir === 'client->agent' && f.frame.method).map(f => ({ method: f.frame.method, sessionId: f.frame.params?.sessionId ?? null, mcpServers: f.frame.params?.mcpServers?.map(s => s.name) ?? null }))
  summary.clientMethods = sent.map(s => s.method)
  summary.attach = sent.filter(s => ['session/new', 'session/resume', 'session/load'].includes(s.method))
  // Request ids restart at 1 in every new process: pair request and response within one process segment
  // (a segment starts at each `initialize` the kernel sends).
  let seg = 0
  const reqs = []
  const resp = new Map()
  for (const f of frames) {
    if (f.dir === 'client->agent' && f.frame.method === 'initialize') seg++
    if (f.dir === 'client->agent' && f.frame.id !== undefined && f.frame.method) reqs.push({ seg, f })
    if (f.dir === 'agent->client' && f.frame.id !== undefined && !f.frame.method) resp.set(`${seg}:${f.frame.id}`, f.frame)
  }
  summary.requests = reqs.map(({ seg: s, f }) => {
    const r = resp.get(`${s}:${f.frame.id}`)
    return { process: s, method: f.frame.method, ok: r ? !r.error : null, error: r?.error ? `${r.error.code} ${r.error.message}${r.error.data ? ` ${JSON.stringify(r.error.data).slice(0, 200)}` : ''}` : null, stopReason: r?.result?.stopReason ?? null }
  })
  summary.messages = runtime.messages(session.id).messages.map(m => `[${m.role}] ${String(m.content).slice(0, 60)}`)
} catch (err) {
  summary.error = String(err?.stack || err)
  process.exitCode = 1
} finally {
  await adapter.dispose()
  await bridge.close()
  runtime.close()
  rmSync(dataDir, { recursive: true, force: true })
}
summary.finishedAt = new Date().toISOString()
// §3.6 rule 3: home directory → `~` before the files are committed (credentials were already redacted at write time).
for (const f of [frameLog, eventLog]) writeFileSync(f, readFileSync(f, 'utf8').split(process.env.HOME).join('~'))
writeFileSync(join(out, 'summary.json'), redactText(JSON.stringify(summary, null, 2)).split(process.env.HOME).join('~') + '\n')
const sha = f => createHash('sha256').update(readFileSync(join(out, f))).digest('hex')
const files = ['frames.jsonl', 'events.jsonl', 'summary.json'].map(f => ({ path: f, sha256: sha(f), bytes: readFileSync(join(out, f)).length }))
writeFileSync(join(out, 'MANIFEST.json'), JSON.stringify({
  command: `${adapter.mode ? `INFINITE_CODE_ACP_MODE=${adapter.mode} ` : ''}node scripts/probe-g13-hermes.mjs`, git_sha: execFileSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(),
  node: process.version, harness: { id: adapter.id, version: adapter.agentInfo?.version ?? null }, started_at: startedAt, finished_at: summary.finishedAt, files,
}, null, 2) + '\n')
console.log(JSON.stringify(summary, null, 2))
