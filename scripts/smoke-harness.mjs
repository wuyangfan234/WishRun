#!/usr/bin/env node
// Opt in per harness. Uses its normal CLI login and up to two small model calls. Never loads user projects.
import { randomBytes } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createHarnessRegistry, engineOf, protocolOf } from '../src/harness/registry.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createStreamJsonAdapter } from '../src/harness/stream-json/adapter.mjs'
import { createPiRpcAdapter } from '../src/harness/pi-rpc/adapter.mjs'
import { createHermesAcpAdapter } from '../src/adapters/hermes-acp.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { RUN_TIMEOUT_MS } from '../src/shared/limits.mjs'
import { classifyHarnessFailure } from '../src/shared/failure-classifier.mjs'
import { harnessStatus, classifyHarnessAvailability } from '../src/harness/status.mjs'
import { makeRegisteredTemp } from '../src/shared/temp-registry.mjs'

const log = { info() {}, warn() {}, error() {}, debug() {} }
const registry = createHarnessRegistry({ log })
const manifest = registry.get(process.argv[2])
const effortArg = process.argv.indexOf('--effort')
const effort = effortArg > 2 ? process.argv[effortArg + 1]?.trim() : ''
const modelArg = process.argv.indexOf('--model')
const model = modelArg > 2 ? process.argv[modelArg + 1]?.trim() : ''
if (!manifest || (effortArg !== -1 && (!effort || effort.startsWith('--'))) || (modelArg !== -1 && (!model || model.startsWith('--')))) {
  console.error('Usage: node scripts/smoke-harness.mjs <harness-id> [--initialize-only] [--model <id>] [--effort <level>]')
  process.exit(2)
}
const engine = engineOf(manifest)
// #150: registered (this process as holder) so a killed run leaves a dir the hygiene sweep can reclaim.
const root = makeRegisteredTemp('ic-harness-', { worktree: new URL('..', import.meta.url).pathname })
const cwd = join(root, 'empty')
mkdirSync(cwd)
const started = Date.now()
const report = {
  id: manifest.id, protocol: protocolOf(manifest), nativeDetected: harnessStatus({ manifest }).installed,
  initialized: false, listed: false, calls: 0, first: false, followUp: false,
}
const marker = randomBytes(8).toString('hex')
const tools = new Map([['probe_value', {
  name: 'probe_value', description: 'Return the read-only probe value.',
  inputSchema: { type: 'object', properties: {} }, readOnly: true,
  async execute() {
    report.calls++
    return { ok: true, content: marker }
  },
}]])
const bridge = createMcpBridge({
  tools, log, serverName: 'infinite-code',
  makeRun: identity => ({ identity, signal: AbortSignal.timeout(RUN_TIMEOUT_MS) }),
})
const common = { cwd, log, mcpListed: ({ sessionId, since, waitMs, signal }) => bridge.whenToolsListed(sessionId, since, waitMs, { signal }) }
const adapter = manifest.id === 'hermes-acp'
  ? createHermesAcpAdapter({ ...common, command: manifest.launch.command, args: manifest.launch.args })
  : { acp: createAcpAdapter, 'stream-json': createStreamJsonAdapter, 'pi-rpc': createPiRpcAdapter }[report.protocol]({ manifest, ...common })
let runtime, sid, url
async function turn(prompt) {
  const result = await runtime.run(sid, prompt, { wait: true })
  if (result.status !== 'completed') throw new Error(result.error || result.status)
  if (effort && runtime.getSessionModelState(sid)?.currentEffort !== effort) throw new Error('ModelRejected: unexpected effort')
  if (model && runtime.getSessionModelState(sid)?.unsupported) throw new Error('ModelRejected: unsupported model switch')
  const last = runtime.messages(sid, { tail: true, limit: 1 }).messages.at(-1)
  return last?.role === 'assistant' && String(last.content).includes(marker)
}
async function check() {
  await adapter.start()
  report.initialized = true
  if (process.argv.includes('--initialize-only')) return
  await bridge.listen(0, '127.0.0.1')
  runtime = createSessionRuntime({
    dataDir: root, defaultCwd: cwd, defaultAgent: engine, adapters: new Map([[engine, adapter]]), log,
    mcpUrlFor: sessionId => url ??= bridge.urlFor(bridge.issueToken({ sessionId })),
  })
  sid = runtime.createSession({ agent: engine, modelConfig: model || effort ? { model, effort } : null }).id
  const echoed = await turn('Connectivity check. Call only the infinite-code MCP tool probe_value once with no arguments. Return only the value it gives you. Do not access files, run commands or use other tools.')
  report.first = echoed && report.calls > 0
  if (!report.first) report.failure = report.calls ? 'wrong-answer' : 'tool-not-called'
  if (report.first) {
    const firstCalls = report.calls
    report.followUp = await turn('Repeat the exact value from your preceding answer. Do not call any tools or perform any other action.') && report.calls === firstCalls
    if (!report.followUp) report.failure = 'continuity'
  }
}
let timer
try {
  await Promise.race([
    check(),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('probe timeout')), 120000) }),
  ])
} catch (error) {
  report.failure = error.message === 'probe timeout' ? 'timeout' : classifyHarnessFailure(error).code
  report.availability = classifyHarnessAvailability(error).state
  report.stage = !report.initialized ? 'initialize' : (sid && bridge.toolsListedSince(sid, 0) ? 'session/prompt' : 'session/new')
  if (report.failure === 'unknown' && report.availability !== 'error') report.failure = report.availability
  if (/HARNESS_MCP_UNSUPPORTED|no per-session MCP injection|does not advertise mcpCapabilities\.http|HTTP MCP entries need/.test(error.message)) report.failure = 'mcp-unsupported'
} finally {
  clearTimeout(timer)
  if (sid) report.listed = bridge.toolsListedSince(sid, 0)
  report.model = runtime?.getSessionModelState(sid)?.actualModelId || ''
  report.effort = runtime?.getSessionModelState(sid)?.currentEffort || ''
  report.harnessState = harnessStatus({ manifest, adapter }).state
  report.ok = report.initialized && (process.argv.includes('--initialize-only') || report.followUp)
  if (runtime?.isRunning(sid)) await runtime.stop(sid).catch(() => {})
  await adapter.dispose()
  runtime?.close()
  await bridge.close()
  rmSync(root, { recursive: true, force: true })
  report.ms = Date.now() - started
  console.log(JSON.stringify(report))
  process.exitCode = report.ok ? 0 : 1
}
