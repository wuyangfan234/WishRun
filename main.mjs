#!/usr/bin/env node
// infinite-code standalone multi-agent coding workbench entry.
// Zero third-party runtime dependencies: wires native core engine (src/core/), per-session ACP runtime
// (src/session-runtime.mjs), per-session Streamable HTTP MCP bridge (src/mcp-bridge.mjs), and native HTTP/SSE/FS
// server serving web/dist/ (src/server.mjs).
//
// Usage:
//   node main.mjs [--host 127.0.0.1] [--port 47100] [--mcp-port 47101] [--allowed-hosts <h1,h2>]
//                 [--data-dir <dir>] [--workspace <dir>] [--harness <id|engine>]
//                 [--rpc <name> [--input '<json>']] [--no-engine] [--no-build-web]
//   node main.mjs --init [--json] [--home <dir>] [--data-dir <dir>] [--workspace <dir>]
//   node main.mjs --doctor [--json] [--data-dir <dir>] [--workspace <dir>] [--harness <id|engine>]
//   node main.mjs --check-update [--json] [--data-dir <dir>]
//   node main.mjs --set-password [--username <name>] [--enable-auth] [--data-dir <dir>]   (password: IC_PASSWORD or stdin)
//   node main.mjs --disable-auth [--data-dir <dir>]                                       (lock-out recovery)
//
// Environment:
//   INFINITE_CODE_HOME           root for data/logs/workspace (default ~/.infinite-code)
//   INFINITE_CODE_DATA_DIR       overrides the data dir       (default $INFINITE_CODE_HOME/data)
//   INFINITE_CODE_HOST           overrides HTTP listen host   (default 127.0.0.1; set 0.0.0.0 for LAN)
//   INFINITE_CODE_ALLOWED_HOSTS  extra allowed Host/Origin hostnames (comma-separated)
//   INFINITE_CODE_TRUST_PROXY    legacy flag, restricted to verified remote hosts from loopback
//   INFINITE_CODE_PORT           overrides the HTTP port      (default 47100)
//   INFINITE_CODE_MCP_PORT       overrides the MCP port       (default port + 1, always 127.0.0.1)
//   INFINITE_CODE_WORKSPACE      default cwd for sessions     (default $INFINITE_CODE_HOME/workspace)
//   INFINITE_CODE_HARNESS        default harness id or engine (default hermes-acp)
//   INFINITE_CODE_HERMES_BIN     hermes executable            (default hermes)
//   INFINITE_CODE_PERMISSION     allow|reject permission mode (default: harness manifest)
//   INFINITE_CODE_ACP_MODE       ACP session mode override    (default: harness manifest; off|none|null|0 = agent default)
//   INFINITE_CODE_<ID>_MODE      per-harness ACP mode override, e.g. INFINITE_CODE_CLAUDE_ACP_MODE=off|auto (read-only lock unchanged)
//   INFINITE_CODE_SKIP_WEB_BUILD 1 = do not (re)build web/dist/ before listening (same as --no-build-web)
//   INFINITE_CODE_RELEASE_SHA    commit reported by GET /up when the kernel does not run from a built release
//   INFINITE_CODE_AUTO_COMPACT   1 = opt-in automatic Chief topic compaction at contextWarnPercent (default off)
//   INFINITE_CODE_MERGE_TRAIN_MAX   approved cards that share one full test run before the merge (default 4, 1 = one by one)
//   INFINITE_CODE_ACP_IDLE_CLOSE_MS close engine sessions unused for this long, those of finished cards at once; their next
//                                   message restores them (default 900000 = 15 minutes, 0 = never close one)
//   INFINITE_CODE_ACP_IDLE_CLOSE_ENGINES   harness ids or engines to do this for besides claude-acp (comma-separated)
//   INFINITE_CODE_HOST_PRESSURE_GUARD  0 = ignore the memory pressure of the host (default: when macOS is short of memory,
//                                   idle engine sessions close earlier; at a critical level new builds, reviews and test gates wait)
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
// #93: never process.exit() straight after writing CLI output — on a macOS pipe the tail is still queued in-process.
import { flushAndExit } from './src/cli/exit.mjs'

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) out[key] = true
    else { out[key] = next; i++ }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const strArg = v => (typeof v === 'string' && v.trim() ? v : undefined)

if (args.init === true) {
  const { formatInitReport, runInit } = await import('./src/init.mjs')
  const report = runInit({
    home: strArg(args.home),
    dataDir: strArg(args['data-dir']),
    workspace: strArg(args.workspace),
  })
  const output = args.json === true ? JSON.stringify(report, null, 2) : formatInitReport(report)
  process.stdout.write(output + '\n')
  await flushAndExit(report.exitCode)
}

// #72: set the login password (and optionally username / enable login) without the web UI. The password is read
// from IC_PASSWORD or stdin (hidden prompt on a TTY), never from argv where `ps` and shell history would see it.
if (args['set-password'] !== undefined || args['disable-auth'] === true) {
  const { runAuthCli } = await import('./src/auth-cli.mjs')
  await flushAndExit(await runAuthCli(args))
}

if (args.doctor === true) {
  const { formatDoctorReport, runDoctor } = await import('./src/doctor.mjs')
  const report = await runDoctor({
    dataDir: strArg(args['data-dir']),
    workspace: strArg(args.workspace),
    harness: strArg(args.harness),
  })
  const output = args.json === true ? JSON.stringify(report, null, 2) : formatDoctorReport(report)
  process.stdout.write(output + '\n')
  await flushAndExit(report.exitCode)
}

const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`WishRun needs Node >= 22.13 (node:sqlite without a flag); found ${process.versions.node}`)
  await flushAndExit(2)
}

const {
  DEFAULT_HOST, DEFAULT_PORT, DEFAULT_DATA_DIR, KERNEL_HOME, STUDIO_PLUGINS_ROOT, isInsideStudioPlugins,
} = await import('./src/config.mjs')
const dataDir = resolve(String(args['data-dir'] || process.env.INFINITE_CODE_DATA_DIR || DEFAULT_DATA_DIR))
if (isInsideStudioPlugins(dataDir)) {
  console.error(`refusing --data-dir inside the protected Studio plugin tree (${STUDIO_PLUGINS_ROOT}); use an isolated directory elsewhere`)
  await flushAndExit(2)
}

if (args['check-update'] === true) {
  const { createUpdateChecker } = await import('./src/core/update-check.mjs')
  const { readUpdateCheckEnabled } = await import('./src/core/db.mjs')
  const { BRAND_NAME } = await import('./src/shared/brand.mjs')
  let settingsError = false
  const checker = createUpdateChecker({
    dataDir,
    getEnabled() {
      try { return readUpdateCheckEnabled(dataDir) } catch { settingsError = true; return false }
    },
  })
  const report = await checker.checkNow({ force: true })
  if (settingsError) report.lastError = 'Cannot read update settings'
  const status = report.lastError ? `检查失败（${report.lastError}）`
    : !report.enabled ? '版本检查已关闭'
    : !report.latestVersion ? '暂无正式版'
    : report.updateAvailable ? `新版本 v${report.latestVersion}\n${report.releaseUrl}`
    : `已是最新（最新正式版 v${report.latestVersion}）`
  const output = args.json === true ? JSON.stringify(report, null, 2) : `${BRAND_NAME} v${report.currentVersion} · ${status}`
  process.stdout.write(output + '\n')
  await flushAndExit(report.lastError ? 1 : 0)
}

const [
  { createLogger },
  { RUN_TIMEOUT_MS },
  {
    formatHostForUrl,
    isLoopbackBindHost,
    listLanUrls,
    parseAllowedHosts,
  },
  { createMcpBridge },
  { createSessionRuntime },
  { createCoreEngine, MCP_SERVER_NAME, openCoreDb },
  { createStandaloneServer },
  { runDoctor },
  { createAcpAdapter, resolveAcpModeOverride },
  { createStreamJsonAdapter },
  { createPiRpcAdapter },
  { createHermesAcpAdapter },
  { createHarnessAdapters, createHarnessRegistry, createProtocolAdapterBuilder, engineOf, protocolOf },
  { acquireDataDirLock },
  { createFaultLog, guardAsync, installProcessFaultHandlers, processFaultSummary, readRecentFaults },
  { createPulse },
  { systemTempRoots },
  { hygieneLayout },
  { idleCloseMs },
  { hostPressureGuardEnabled, readHostPressure },
  { createBackupService },
  { assertNoPendingRestore },
  { DatabaseFailure, classifyDatabaseError },
  { databaseFailureReport, openStartupDatabases },
] = await Promise.all([
  import('./src/shared/logger.mjs'),
  import('./src/shared/limits.mjs'),
  import('./src/http.mjs'),
  import('./src/mcp-bridge.mjs'),
  import('./src/session-runtime.mjs'),
  import('./src/core/index.mjs'),
  import('./src/server.mjs'),
  import('./src/doctor.mjs'),
  import('./src/harness/acp/adapter.mjs'),
  import('./src/harness/stream-json/adapter.mjs'),
  import('./src/harness/pi-rpc/adapter.mjs'),
  import('./src/adapters/hermes-acp.mjs'),
  import('./src/harness/registry.mjs'),
  import('./src/lock.mjs'),
  import('./src/shared/runtime-faults.mjs'),
  import('./src/shared/pulse.mjs'),
  import('./src/shared/temp-registry.mjs'),
  import('./src/core/hygiene.mjs'),
  import('./src/core/idle-sessions.mjs'),
  import('./src/core/host-pressure.mjs'),
  import('./src/core/backup.mjs'),
  import('./src/core/restore-marker.mjs'),
  import('./src/core/database-failure.mjs'),
  import('./src/core/database-startup.mjs'),
])

const isRpcMode = typeof args.rpc === 'string' && args.rpc.trim().length > 0
const rawHost = strArg(args.host) || strArg(process.env.INFINITE_CODE_HOST) || DEFAULT_HOST
const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
const allowLan = !isLoopbackBindHost(host)
const allowedHosts = parseAllowedHosts(strArg(args['allowed-hosts']) || process.env.INFINITE_CODE_ALLOWED_HOSTS || '')
const port = Number(strArg(args.port) ?? strArg(process.env.INFINITE_CODE_PORT) ?? DEFAULT_PORT)
const mcpPort = Number(
  strArg(args['mcp-port']) ??
  strArg(process.env.INFINITE_CODE_MCP_PORT) ??
  (port === 0 ? 0 : port + 1),
)
const workspace = resolve(String(args.workspace || process.env.INFINITE_CODE_WORKSPACE || join(KERNEL_HOME, 'workspace')))
const harness = String(strArg(args.harness) || process.env.INFINITE_CODE_HARNESS || 'hermes-acp')
const noEngine = args['no-engine'] === true
// In --rpc mode send structured logs to stderr so stdout carries pure JSON.
const log = createLogger({
  write: isRpcMode
    ? line => process.stderr.write(line + '\n')
    : line => process.stdout.write(line + '\n'),
})

const hasExplicitHome = Boolean(strArg(process.env.INFINITE_CODE_HOME))
const logsDir = dataDir !== resolve(DEFAULT_DATA_DIR) && !hasExplicitHome
  ? join(dataDir, 'logs')
  : join(KERNEL_HOME, 'logs')
// #150 hygiene roots beyond the data dir (src/core/hygiene.mjs hygieneLayout): none for one-shot, engine-less and
// node --test kernels; the per-user system temp roots only for the kernel on the canonical default data dir or with
// INFINITE_CODE_HYGIENE_SYSTEM_TEMP=1, so a hand-started instance on its own INFINITE_CODE_HOME never sweeps the host.
const hygieneRoots = hygieneLayout({ dataDir, kernelHome: KERNEL_HOME, isRpcMode, noEngine, systemRoots: systemTempRoots })

// #48: no async failure may disappear or kill the kernel unobserved. Every guarded/forwarded rejection and
// every process-level unhandledRejection is logged at ERROR with its full stack, appended to
// logs/runtime-faults.jsonl and counted in get-diagnostics `runtimeFaults`. Rejections keep the kernel serving
// (exiting would drop every running build/review session); an uncaught exception still exits non-zero.
const faults = createFaultLog({ limit: 50, file: join(logsDir, 'runtime-faults.jsonl') })
installProcessFaultHandlers({
  log,
  faults,
  onFatal: () => {
    setTimeout(() => process.exit(1), 5000).unref()
    stop(1, { reason: 'uncaughtException' }).catch(() => process.exit(1))
  },
})

async function exitDatabaseFailure(err) {
  if (!(err instanceof DatabaseFailure)) throw err
  // Node 22 queues its SQLite ExperimentalWarning on nextTick. Leave the JSON as the last stderr line.
  await new Promise(resolve => process.nextTick(resolve))
  process.stderr.write(JSON.stringify(databaseFailureReport(err, dataDir)) + '\n')
  await flushAndExit(err.exitCode)
}

// G22: single-instance dataDir lock. Only one workbench process may hold a dataDir at a time.
let dataLock = null
try {
  mkdirSync(workspace, { recursive: true })
  dataLock = acquireDataDirLock(dataDir)
} catch (err) {
  if (err?.code === 'KERNEL_DATADIR_LOCKED') {
    console.error(err.message)
    await flushAndExit(2)
  }
  if (classifyDatabaseError(err) === 'disk') await exitDatabaseFailure(new DatabaseFailure('disk'))
  throw err
}
if (dataLock.recoveredStale) {
  log.warn('[workbench] recovered stale dataDir lock', { stalePid: dataLock.recoveredStale.pid })
}
process.once('exit', () => { try { dataLock?.release() } catch {} })

// #355: an in-place restore that was cut short can leave databases from two points in time. Checked under the lock (a
// restore holds it while it runs) and before either database is opened.
let migrationTrial = null
try {
  if (!isRpcMode) {
    const { startMigration } = await import('./src/core/migration/restore.mjs')
    migrationTrial = await startMigration(dataDir)
  }
  assertNoPendingRestore(dataDir)
} catch (err) {
  console.error(err.message)
  await flushAndExit(2)
}

// #92: web/dist/ is not committed. Before anything listens, make sure the artifacts exist and are not older than
// frontend sources; rebuild synchronously when they are. A failed build exits non-zero (no listener with a
// missing/stale UI). One-shot commands (--init/--doctor/--rpc/--check-update/--set-password) never build: doctor must be able to
// report a missing bundle as it is.
if (!isRpcMode) {
  const { ensureWebDist, shouldSkip } = await import('./scripts/ensure-web-dist.mjs')
  const webDist = ensureWebDist({ log, skip: shouldSkip(process.argv.slice(2), process.env) })
  if (webDist.action === 'failed') await flushAndExit(1)
}

// K6-2/K6-3: scan harnesses/*/harness.json and build lazy-start adapters keyed by engine name.
const harnesses = createHarnessRegistry({ log })
const defaultManifest = harnesses.get(harness) || harnesses.byEngine(harness)
const defaultAgent = defaultManifest ? engineOf(defaultManifest) : harness

let core = null
let http = null
let backups = null
let stopping = false

const bridge = createMcpBridge({
  getTools: () => core?.tools || new Map(),
  makeRun: identity => ({
    identity: { userId: 1, profile: 'default', ...identity },
    signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
  }),
  log,
  callLog: join(logsDir, 'mcp-calls.jsonl'),
  serverName: MCP_SERVER_NAME,
})

// #417 Unverified engines are the user's own choice; what they advertise is still checked (adapter canPark).
const sessionCloseEngines = String(process.env.INFINITE_CODE_ACP_IDLE_CLOSE_ENGINES || '').split(',').map(name => name.trim()).filter(Boolean)

const adapters = noEngine
  ? null
  : createHarnessAdapters({
      registry: harnesses,
      log,
      build: m => {
        const common = {
          cwd: workspace,
          permission: process.env.INFINITE_CODE_PERMISSION || undefined,
          mode: resolveAcpModeOverride(m, process.env),
          mcpListed: ({ sessionId, since, waitMs, signal }) => bridge.whenToolsListed(sessionId, since, waitMs, { signal }),
          log,
          frameLog: join(logsDir, m.id === 'hermes-acp' ? 'acp-frames.jsonl' : `acp-frames-${m.id}.jsonl`),
        }
        if (m.id === 'hermes-acp') {
          return createHermesAcpAdapter({
            ...common,
            command: process.env.INFINITE_CODE_HERMES_BIN || m.launch?.command || 'hermes',
            args: m.launch?.args || ['acp', '--accept-hooks'],
          })
        }
        // #65: the manifest's protocol picks the adapter family (absent = acp).
        return createProtocolAdapterBuilder({
          acp: manifest => createAcpAdapter({ manifest, ...common, sessionCloseEngines }),
          'stream-json': manifest => createStreamJsonAdapter({
            manifest,
            cwd: common.cwd,
            log,
            mcpListed: common.mcpListed,
            frameLog: join(logsDir, `stream-json-${manifest.id}.jsonl`),
          }),
          'pi-rpc': manifest => createPiRpcAdapter({ ...common, manifest, frameLog: join(logsDir, `pi-rpc-${manifest.id}.jsonl`) }),
        })(m)
      },
    })

const mcpTokens = new Map()
const revokeSessionMcp = sid => {
  const key = String(sid || '')
  if (!key) return
  mcpTokens.delete(key)
  bridge.revokeSession(key)
}

const openKernel = connection => createSessionRuntime({
  dataDir,
  connection,
  adapters: adapters || new Map(),
  defaultAgent,
  log,
  defaultCwd: workspace,
  mcpServerName: MCP_SERVER_NAME,
  // handleRuntimeEvent is async: never drop its promise (#48). A rejection is logged + recorded, not fatal.
  emitPluginEvent: (type, data) => guardAsync(() => core?.handleRuntimeEvent?.({ type, data }), {
    log,
    faults,
    source: 'runtime-event',
    context: { type: String(type || '') },
    message: '[workbench] runtime event handler failed',
  }),
  mcpUrlFor: adapters && !isRpcMode
    ? sid => {
        const key = String(sid)
        let token = mcpTokens.get(key)
        if (!token) {
          token = bridge.issueToken({ sessionId: key, userId: 1, profile: 'default' })
          mcpTokens.set(key, token)
        }
        return bridge.urlFor(token)
      }
    : null,
  onSessionRemoved: revokeSessionMcp,
})

// #357 No MCP or HTTP listener until both databases pass. The bridge is still ready before queue recovery.
let databases
try {
  databases = openStartupDatabases({
    dataDir, log, openKernel, staleLock: Boolean(dataLock.recoveredStale), oneShot: isRpcMode,
    openCore: connection => openCoreDb({ dataDir, workspaceDir: workspace, defaultHarness: harness, log, connection }),
  })
} catch (err) {
  await exitDatabaseFailure(err)
}
const { runtime, coreDb, lastExit } = databases
// #360 A killed kernel wrote no reason. The fault log may still name what it survived shortly before.
if (lastExit && !lastExit.clean && !lastExit.fault && dataLock.recoveredStale) {
  lastExit.fault = processFaultSummary(readRecentFaults(faults.file, Date.parse(dataLock.recoveredStale.acquiredAt)))
}
if (lastExit && !lastExit.clean) log.warn('[workbench] the previous run did not shut down cleanly', lastExit)
const pulse = isRpcMode ? null : createPulse({
  onEvent: ({ suspectedSleep, durationMs, meanMs, p99Ms }) => (suspectedSleep
    ? log.info('[pulse] the kernel did not run, the computer may have slept', { durationMs })
    : log.warn('[pulse] event loop blocked', { durationMs, meanMs, p99Ms })),
})

log.info(`[workbench] harness registry: ${harnesses.list().map(m => `${m.id}(${engineOf(m)}${protocolOf(m) === 'acp' ? '' : `, ${protocolOf(m)}`})`).join(', ') || '(empty)'}; skipped=${harnesses.skipped().length}`)
if (!defaultManifest) log.warn(`[workbench] INFINITE_CODE_HARNESS=${harness} is not in the registry (${harnesses.dir})`)
if (adapters && !isRpcMode) {
  const bridgeAddr = await bridge.listen(mcpPort, '127.0.0.1')
  log.info(`[workbench] MCP bridge on http://${bridgeAddr.address}:${bridgeAddr.port}/mcp/<session-token>`)
  const failedNote = adapters.failed?.length ? `; failed=${adapters.failed.length}` : ''
  log.info(`[workbench] harnesses ready (lazy start): ${[...adapters.entries()].map(([eng, a]) => `${eng}→${a.id}`).join(', ') || '(none)'}; default=${defaultAgent}${failedNote}`)
} else if (noEngine) {
  log.warn('[workbench] --no-engine: sessions accept input but no ACP harness is attached')
}

core = createCoreEngine({
  dataDir,
  coreDb,
  workspaceDir: workspace,
  runtime,
  bridge,
  registry: harnesses,
  adapters,
  defaultHarness: harness,
  emitEvent: (type, data) => http?.broadcast?.({ type, data }),
  doctorFn: () => runDoctor({ dataDir, workspace, harness }),
  faults,
  pulse,
  lastExit,
  log,
  schedulePollMs: isRpcMode ? 0 : 15000,
  logDir: logsDir, // #59: capacity view + daily rotation of the JSONL logs above
  hygiene: hygieneRoots && {
    ...hygieneRoots,
    managedHome: dataDir === resolve(KERNEL_HOME, 'data') ? KERNEL_HOME : '',
  },
  // #52: reconciliation always runs (DB state is engine-independent; kernel.lock above guarantees no other process
  // owns these runs). The queue drains only when builds can really start and outlive this process.
  drainOnStartup: !isRpcMode && !noEngine,
  harnessAutoProbe: !isRpcMode && !noEngine,
  // Opt-in: compact a Chief topic in the background once a turn leaves it at or above contextWarnPercent.
  autoCompact: process.env.INFINITE_CODE_AUTO_COMPACT === '1',
  mergeTrainLimit: process.env.INFINITE_CODE_MERGE_TRAIN_MAX,
  acpIdleCloseMs: idleCloseMs(process.env.INFINITE_CODE_ACP_IDLE_CLOSE_MS),
  // A one-shot --rpc process has no poll timer that would let waiting work go on.
  readHostPressure: !isRpcMode && hostPressureGuardEnabled(process.env.INFINITE_CODE_HOST_PRESSURE_GUARD) ? readHostPressure : null,
})

log.info(`[workbench] core ready: db=${core.db.dbPath} tools=${core.tools.size} dataDir=${dataDir} workspace=${workspace} node=${process.versions.node}`)
// Not awaited: the reconciliation itself already ran synchronously inside createCoreEngine; only the queue drain
// is pending here and must not delay signal handlers / the HTTP listener. The promise never rejects.
core.startupRecovery.then(r => log.info(`[workbench] startup recovery: interrupted=${r.interrupted.length} requeued=${r.requeued.length} topicsReset=${r.topicsReset?.length || 0} drained=${r.drained}${r.errors?.length ? ` errors=${r.errors.length}` : ''}`))

async function stop(code = 0, exit = {}) {
  if (stopping) return
  stopping = true
  log.info('[workbench] shutting down')
  // #360 First, so a shutdown that hangs or gets killed still says how it began. A complete one replaces it below.
  databases.recordExit({ reason: 'incomplete', exitCode: code, fault: processFaultSummary(faults.snapshot().recent), ...exit })
  pulse?.stop()
  core.beginShutdown()
  const backupStopped = backups?.stop()
  // An open HTTP request can itself be waiting for a prompt. Stop intake and cancel
  // concurrently, keeping SQLite and the MCP bridge available for the final updates.
  let clean = code === 0
  const draining = runtime.shutdown().catch(err => {
    clean = false
    log.warn('[workbench] session shutdown failed', { error: String(err) })
  })
  try { await http?.close() } catch {}
  await draining
  await backupStopped
  if (clean) databases.beforeClose()
  try { if (!await core.dispose()) clean = false } catch { clean = false }
  try { if (!runtime.close()) clean = false } catch { clean = false }
  // Fingerprint the files immediately after the last close. Do not certify changes made while adapters drain.
  if (clean) {
    databases.markClean(exit)
    try { http?.migrationHandoff?.() } catch {
      log.warn('[workbench] migration cancelled before restart')
      code = 2
    }
  }
  try { await bridge?.close() } catch {}
  for (const a of adapters?.values() || []) { try { await a.dispose() } catch {} }
  try { dataLock?.release() } catch {}
  log.info('[workbench] stopped')
  await flushAndExit(code)
}
process.on('SIGINT', () => { stop(0, { signal: 'SIGINT' }).catch(() => process.exit(0)) })
process.on('SIGTERM', () => { stop(0, { signal: 'SIGTERM' }).catch(() => process.exit(0)) })

if (isRpcMode) {
  try {
    const input = typeof args.input === 'string' ? JSON.parse(args.input) : undefined
    const out = await core.dispatchRpc(String(args.rpc), input)
    process.stdout.write(JSON.stringify(out, null, 2) + '\n')
    await stop(0)
  } catch (err) {
    log.error(`[workbench] rpc ${args.rpc} failed`, { error: String(err?.message || err) })
    await stop(1)
  }
} else {
  // Keep CLI ownership separate. The server refreshes the settings partition after each successful write.
  let settingsAllowedHosts = new Set()
  try {
    settingsAllowedHosts = parseAllowedHosts(String(core.db.getSettings()?.allowedHosts || ''))
  } catch (err) {
    log.warn('[workbench] could not read allowedHosts setting', { error: String(err?.message || err) })
  }
  const cliAllowedHosts = [...allowedHosts]
  for (const h of settingsAllowedHosts) allowedHosts.add(h)
  http = createStandaloneServer({
    core,
    runtime,
    log,
    allowLan,
    allowedHosts,
    hostSources: { cli: cliAllowedHosts, settings: [...settingsAllowedHosts] },
    trustProxy: args['trust-proxy'] === true || process.env.INFINITE_CODE_TRUST_PROXY === '1',
  })
  const addr = await http.listen(port, host)
  await migrationTrial?.healthy()
  // Child kernels launched by node --test must stay offline. The checker has its own injected-clock tests.
  if (!process.env.NODE_TEST_CONTEXT) core.updateChecker.start()
  // #355: daily backup of both databases, only in a kernel that is up and serving. --rpc and --no-engine never get one.
  if (!noEngine && !stopping) {
    backups = createBackupService({ dataDir, log })
    backups.start()
    log.info(`[workbench] daily database backup: ${backups.outDir}`)
  }
  log.info(`[workbench] listening on http://${formatHostForUrl(addr.address)}:${addr.port}`)
  if (allowLan) {
    const lanUrls = listLanUrls({ address: addr.address, port: addr.port })
    const urlText = lanUrls.length ? lanUrls.join(', ') : `http://${formatHostForUrl(addr.address)}:${addr.port}`
    const extraNote = allowedHosts.size ? `; allowedHosts=${[...allowedHosts].join(',')}` : ''
    // #72: unchanged wording while login is off; the setting is per request, so this only reflects start-up.
    let authNote = 'no auth'
    try { if (core.db.getAuthConfig().enabled) authNote = 'login required' } catch {}
    log.info(`[workbench] LAN access enabled (${authNote}; MCP bridge remains 127.0.0.1-only): ${urlText}${extraNote}`)
  } else if (allowedHosts.size) {
    log.info(`[workbench] extra allowed hosts: ${[...allowedHosts].join(',')}`)
  }
}
