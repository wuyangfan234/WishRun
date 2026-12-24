// @tier integration @area server ops
// Standalone workbench kernel primitive tests (zero external plugin dependency).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEventBus, matchesPattern } from '../src/events.mjs'
import { createLogger } from '../src/shared/logger.mjs'
import { RUN_TIMEOUT_MS } from '../src/shared/limits.mjs'
import { safeJoin, MIME } from '../src/http.mjs'
import { canonicalPath, isInsideStudioPlugins, DEFAULT_PORT } from '../src/config.mjs'
import { createCoreEngine, MCP_SERVER_NAME } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const silentLog = () => {
  const lines = []
  const push = level => (message, data) => lines.push({ level, message, data })
  return { lines, info: push('info'), warn: push('warn'), error: push('error') }
}
const tempDir = () => makeTempRoot('infinite-code-test-')

test('logger & limits: createLogger formats structured lines and RUN_TIMEOUT_MS is 120 s', () => {
  const lines = []
  const log = createLogger({ write: l => lines.push(l), prefix: 'test-wb' })
  log.info('hello', { k: 1 })
  log.warn('careful')
  log.error('boom', { code: 'E' })
  assert.equal(lines.length, 3)
  assert.match(lines[0], /INFO\s+\[test-wb\] hello \{"k":1\}$/)
  assert.match(lines[1], /WARN\s+\[test-wb\] careful$/)
  assert.match(lines[2], /ERROR \[test-wb\] boom \{"code":"E"\}$/)
  assert.equal(RUN_TIMEOUT_MS, 120000)
  assert.equal(MCP_SERVER_NAME, 'infinite-code')
})

test('events bus: exact / prefix.* / * patterns deliver to handlers with fresh RunContext', async () => {
  assert.equal(matchesPattern('chat.*', 'chat.run.completed'), true)
  assert.equal(matchesPattern('chat.*', 'group.run.completed'), false)
  assert.equal(matchesPattern('*', 'x'), true)
  assert.equal(matchesPattern('chat.run.completed', 'chat.run.completed'), true)

  const bus = createEventBus({
    makeRun: (identity = {}) => ({
      identity: { userId: 1, profile: 'default', ...identity },
      signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
    }),
    log: silentLog(),
  })
  const seen = []
  const off = bus.on('chat.*', (event, run) => {
    seen.push([event.type, run.identity.profile, typeof run.signal.aborted])
  })
  assert.equal(await bus.emit('chat.run.completed', { session_id: 's' }), 1)
  assert.equal(await bus.emit('group.run.completed', {}), 0)
  off()
  assert.equal(await bus.emit('chat.run.completed', {}), 0)
  assert.deepEqual(seen, [['chat.run.completed', 'default', 'boolean']])
})

test('guards: the Studio plugin tree is refused after symlink and case normalisation', () => {
  const studio = join(homedir(), '.hermes-web-ui', 'plugins', 'global', 'plugin-data', 'legacy-plugin')
  assert.equal(isInsideStudioPlugins(studio), true)
  assert.equal(isInsideStudioPlugins(join(studio, 'nested', 'dir')), true)
  if (['darwin', 'win32'].includes(process.platform)) assert.equal(isInsideStudioPlugins(studio.toUpperCase()), true)
  else assert.equal(isInsideStudioPlugins(studio.toUpperCase()), false, 'case-sensitive FS: a different path')
  assert.equal(isInsideStudioPlugins(join(homedir(), '.infinite-code', 'data')), false)
  assert.equal(canonicalPath(join(homedir(), '.infinite-code', 'data')), join(canonicalPath(homedir()), '.infinite-code', 'data'))
  assert.equal(DEFAULT_PORT, 47100)
  assert.equal(MIME['.html'], 'text/html; charset=utf-8')
  assert.equal(MIME['.js'], 'text/javascript; charset=utf-8')
})

test('core engine: initializes infinite-code.sqlite, registers native MCP tools, and answers get-state & get-diagnostics', async () => {
  const dir = tempDir()
  const core = createCoreEngine({ dataDir: dir, workspaceDir: dir, log: silentLog() })
  try {
    assert.ok(core.db.dbPath.endsWith('infinite-code.sqlite'))
    assert.ok(core.tools.size >= 12, `expected native MCP tools, got ${core.tools.size}`)

    const state = await core.dispatchRpc('get-state', {})
    assert.equal(typeof state, 'object')
    assert.ok(Array.isArray(state.todos))
    assert.ok(Array.isArray(state.agents))
    assert.ok(state.agents.length >= 3, 'default agents seeded')

    const diag = await core.dispatchRpc('get-diagnostics', {})
    assert.equal(diag.brand, 'WishRun')
    assert.equal(diag.mcpServerName, 'infinite-code')
    assert.equal(diag.mcpToolsCount, core.tools.size)
  } finally {
    core.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('http: standalone server serves web/dist SPA, RPC endpoint, 404 on unknown RPC, and path containment', async () => {
  const dir = tempDir()
  const core = createCoreEngine({ dataDir: dir, workspaceDir: dir, log: silentLog() })
  const http = createStandaloneServer({ core, log: silentLog() })
  try {
    const { port, address } = await http.listen(0)
    assert.equal(address, '127.0.0.1')
    const base = `http://127.0.0.1:${port}`

    const page = await fetch(`${base}/`)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /\/dist\/app\.js/)

    const rpc = await fetch(`${base}/api/rpc/get-diagnostics`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    const body = await rpc.json()
    assert.equal(rpc.status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.result.brand, 'WishRun')

    const missing = await fetch(`${base}/api/rpc/no-such-rpc`, { method: 'POST', body: '{}' })
    assert.equal(missing.status, 404)
    const missingBody = await missing.json()
    assert.equal(missingBody.code, 'RPC_NOT_FOUND')

    const baseDir = join(tmpdir(), 'a', 'b')
    assert.equal(safeJoin(baseDir, '../../etc/passwd'), null)
    assert.equal(safeJoin(baseDir, 'x/../../y'), null)
    assert.equal(safeJoin(baseDir, 'c/d.png'), join(baseDir, 'c', 'd.png'))
    assert.equal((await fetch(`${base}/dist/..%2F..%2Fpackage.json`)).status, 403)
  } finally {
    await http.close()
    core.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
