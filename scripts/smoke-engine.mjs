#!/usr/bin/env node
// Engine smoke test: real hermes acp + real MCP bridge + standalone core engine, one tiny prompt.
// Usage: node scripts/smoke-engine.mjs ["prompt"] [--keep]
import { readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine, MCP_SERVER_NAME } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createHermesAcpAdapter } from '../src/adapters/hermes-acp.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createLogger } from '../src/shared/logger.mjs'
import { RUN_TIMEOUT_MS } from '../src/shared/limits.mjs'
import { KERNEL_HOME } from '../src/config.mjs'
import { flushAndExit } from '../src/cli/exit.mjs'
import { makeRegisteredTemp, unregisterTemp } from '../src/shared/temp-registry.mjs'

const argv = process.argv.slice(2)
const keep = argv.includes('--keep')
const promptText = argv.find(a => !a.startsWith('--')) || 'Reply with exactly: PONG'

const log = createLogger({ prefix: 'smoke' })
// #150: registered (this process as holder); --keep unregisters them: kept dirs are then only reported, never removed by name.
const repoDir = new URL('..', import.meta.url).pathname
const dataDir = makeRegisteredTemp('infinite-code-smoke-', { worktree: repoDir })
const workspace = makeRegisteredTemp('infinite-code-ws-', { worktree: repoDir })
const callLog = join(KERNEL_HOME, 'logs', 'smoke-mcp-calls.jsonl')

let core = null
let runtime = null
const bridge = createMcpBridge({
  getTools: () => core?.tools || new Map(),
  makeRun: identity => ({ identity: { userId: 1, profile: 'default', ...identity }, signal: AbortSignal.timeout(RUN_TIMEOUT_MS) }),
  log,
  callLog,
  serverName: MCP_SERVER_NAME,
})

const adapter = createHermesAcpAdapter({
  command: process.env.INFINITE_CODE_HERMES_BIN || 'hermes',
  args: ['acp', '--accept-hooks'],
  cwd: workspace,
  log,
  frameLog: join(KERNEL_HOME, 'logs', 'smoke-acp-frames.jsonl'),
  mcpListed: ({ sessionId, since, waitMs, signal }) => bridge.whenToolsListed(sessionId, since, waitMs, { signal }),
})

let exitCode = 0
try {
  const { port } = await bridge.listen(0, '127.0.0.1')
  const info = await adapter.start()
  log.info(`[smoke] harness ${info.name} v${info.version}; MCP bridge on :${port}`)

  const mcpTokens = new Map()
  runtime = createSessionRuntime({
    dataDir,
    adapter,
    log,
    defaultCwd: workspace,
    mcpServerName: MCP_SERVER_NAME,
    emitPluginEvent: (type, data) => { core?.handleRuntimeEvent?.({ type, data }) },
    mcpUrlFor: sid => {
      const key = String(sid)
      let tok = mcpTokens.get(key)
      if (!tok) {
        tok = bridge.issueToken({ sessionId: key, userId: 1, profile: 'default' })
        mcpTokens.set(key, tok)
      }
      return bridge.urlFor(tok)
    },
    onSessionRemoved: sid => { mcpTokens.delete(String(sid)); bridge.revokeSession(sid) },
  })
  core = createCoreEngine({ dataDir, workspaceDir: workspace, runtime, bridge, log, schedulePollMs: 0 })
  log.info(`[smoke] core ready: tools=${core.tools.size}`)

  const created = runtime.createSession({ title: 'smoke', agent: 'hermes' })
  log.info(`[smoke] session ${created.id} created`)

  const started = Date.now()
  const result = await runtime.run(created.id, promptText, { wait: true })
  log.info(`[smoke] run finished in ${Date.now() - started} ms: ${JSON.stringify({ status: result.status, usage: result.usage })}`)

  const page = runtime.messages(created.id, { limit: 20 })
  const last = page.messages[page.messages.length - 1]
  console.log('\n===== TRANSCRIPT =====')
  for (const m of page.messages) {
    console.log(`[${m.role}] ${String(m.content).slice(0, 400)}`)
  }
  console.log('===== END =====\n')
  console.log('RESULT ' + JSON.stringify({
    ok: result.status === 'completed',
    status: result.status,
    messages: page.total,
    lastRole: last?.role || '',
    lastText: String(last?.content || '').slice(0, 120),
    usage: result.usage || null,
    hasMcpUrl: true,
  }))

  if (existsSync(callLog)) {
    const lines = readFileSync(callLog, 'utf8').split('\n').filter(Boolean).slice(-5)
    console.log('MCP_CALLS_TAIL ' + JSON.stringify(lines.map(l => JSON.parse(l).tool || JSON.parse(l).method)))
  }
} catch (err) {
  log.error(`[smoke] failed: ${String(err?.message || err)}`)
  console.error(err?.stack || '')
  exitCode = 1
} finally {
  try { core?.dispose() } catch {}
  try { runtime?.close() } catch {}
  try { await bridge.close() } catch {}
  try { await adapter.dispose() } catch {}
  if (!keep) { try { rmSync(dataDir, { recursive: true, force: true }) } catch {} ; try { rmSync(workspace, { recursive: true, force: true }) } catch {} }
  else {
    unregisterTemp(dataDir)
    unregisterTemp(workspace)
    log.info(`[smoke] kept dataDir=${dataDir} workspace=${workspace}`)
  }
}
await flushAndExit(exitCode)
