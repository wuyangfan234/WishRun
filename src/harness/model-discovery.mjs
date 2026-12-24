// Zero-dependency per-harness availability & full model discovery service.
// Runs strictly zero-token probes (never dispatches a chat prompt), watches credential changes
// for external login auto-activation, and persists discovered catalogs atomically under dataDir.
import { execCli, killTree, spawnCli } from './cli-process.mjs'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { probeDirectory, releaseSession } from './acp/session-cleanup.mjs'
import {
  authSnapshotFor, codexModelFields, detectSpecFor, hermesProfileId,
  readDiscoveryFile, resolveHermesDiscoveryHome, resolveHermesProfile, resolveNativeBinary,
} from './detect-specs.mjs'
import { hermesBinaryId } from './hermes-version.mjs'
import { resolveHarnessLaunch } from './launch-resolver.mjs'
import { hermesDefault } from './hermes-default.mjs'
import { hermesCacheRows } from './hermes-cache-rows.mjs'
import { AUTHORITATIVE_STATUSES, discoverHermesCustom, HERMES_STALE_SERVE_S } from './hermes-custom-models.mjs'
import { classifyHarnessAvailability, flattenAcpConfigOptions, launchOf } from './status.mjs'
import { acpBaseModels, dshAccountDefault } from './acp/model-options.mjs'
import { enrichDshModels, readDshLocalConfig } from './dsh-config.mjs'
import { modelEfforts, normalizeEfforts } from '../shared/reasoning-effort.mjs'
import { VERSION } from '../shared/version.mjs'

export { probeDirectory }

// #131 Version 3 adds per-endpoint confirmation records for Hermes (`named`). Builds before it accept
// version 2 only, so a rollback ignores this file and revalidates the Hermes local catalog from scratch
// instead of merging back rows these records retired. That is a full cold rescan of every harness (their
// cached catalogs, reported efforts and runtime rows are dropped too), run against the pre-#131 build for a
// non-Hermes entry and for a Hermes entry with `named` records. A version 2 file is still read on upgrade, its
// Hermes local rows revalidated first.
const CACHE_VERSION = 3
const LEGACY_CACHE_VERSION = 2
const DEFAULT_PROBE_TIMEOUT_MS = 12_000
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000
const DEFAULT_WATCH_INTERVAL_MS = 20_000
export const DEFAULT_MIN_REPROBE_INTERVAL_MS = 5 * 60 * 1000
const MANUAL_DEBOUNCE_MS = 1000
const DEFAULT_CONCURRENCY = 3
const MAX_BUFFER_BYTES = 4 * 1024 * 1024
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

function stripAnsi(s) {
  return String(s || '').replace(ANSI_RE, '')
}

function inferContextWindowFromText(text) {
  const m = /\[(\d+(?:\.\d+)?)\s*([mk])\]/i.exec(String(text || ''))
  if (!m) return null
  const num = Number(m[1])
  if (!Number.isFinite(num) || num <= 0) return null
  return Math.round(num * (m[2].toLowerCase() === 'm' ? 1_000_000 : 1_000))
}

export function normalizeDiscoveredModel(raw, { harness = '', engine = '' } = {}) {
  if (!raw) return null
  const id = typeof raw === 'string'
    ? raw.trim()
    : String(raw.id || raw.modelId || raw.model || raw.resolvedModel || raw.value || '').trim()
  if (!id) return null
  const obj = typeof raw === 'object' ? raw : {}
  const name = String(obj.name || obj.displayName || id).trim() || id
  const description = String(obj.description || '').trim()
  const autoProvider = obj.autoProvider === true
  let provider = String(obj.provider || obj.providerID || '').trim()
  if (!provider && id.startsWith('[') && id.endsWith(']')) {
    try {
      const tuple = JSON.parse(id)
      if (Array.isArray(tuple) && tuple.length >= 2 && typeof tuple[0] === 'string') provider = tuple[0].trim()
    } catch {}
  }
  if (!provider && !autoProvider) {
    if (id.includes(':')) provider = id.split(':')[0]
    else if (id.includes('/')) provider = id.split('/')[0]
  }
  const rawCtx = Number(obj.contextWindow ?? obj.context_window ?? obj.limit?.context ?? 0)
  const contextWindow = (Number.isFinite(rawCtx) && rawCtx > 0)
    ? Math.floor(rawCtx)
    : (inferContextWindowFromText(id) || inferContextWindowFromText(name) || null)
  const reasoningEfforts = modelEfforts(obj)
  const defaultEffort = String(obj.defaultEffort || obj.defaultReasoningEffort || '').trim().toLowerCase()
  return {
    id,
    name,
    ...(description ? { description: description.slice(0, 240) } : {}),
    harness: String(obj.harness || harness || '').trim(),
    engine: String(obj.engine || engine || '').trim(),
    ...(autoProvider ? { autoProvider } : provider ? { provider } : {}),
    ...(reasoningEfforts.length ? { reasoningEfforts } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(obj.isDefault ? { isDefault: true } : {}),
  }
}

export function dedupeModels(list, { preferFirstEfforts = false } = {}) {
  const byKey = new Map()
  for (const item of list || []) {
    if (!item?.id) continue
    const key = `${item.harness || item.engine || ''}\0${item.id}`
    const prev = byKey.get(key)
    if (!prev) {
      byKey.set(key, item)
      continue
    }
    const merged = {
      ...prev,
      ...item,
      name: (item.name && item.name !== item.id) ? item.name : prev.name,
    }
    // Runtime rows can infer a provider from a slash or variant suffix. The
    // configured automatic route survives enrichment and disk round trips.
    if (merged.autoProvider) delete merged.provider
    const desc = item.description || prev.description
    if (desc) merged.description = desc
    else delete merged.description
    const ctx = item.contextWindow || prev.contextWindow
    if (ctx) merged.contextWindow = ctx
    else delete merged.contextWindow
    const usePrevious = !item.reasoningEfforts?.length || (preferFirstEfforts && prev.reasoningEfforts?.length)
    const efforts = usePrevious ? prev.reasoningEfforts : item.reasoningEfforts
    if (efforts?.length) merged.reasoningEfforts = efforts
    else delete merged.reasoningEfforts
    const defEff = item.defaultEffort || prev.defaultEffort
    if (defEff) merged.defaultEffort = defEff
    else delete merged.defaultEffort
    if (prev.isDefault || item.isDefault) merged.isDefault = true
    else delete merged.isDefault
    byKey.set(key, merged)
  }
  return [...byKey.values()]
}

function killChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  killTree(child, 'SIGTERM', { group: false })
  const hard = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      killTree(child, 'SIGKILL', { group: false })
    }
  }, 1500)
  hard.unref?.()
}

function execText(bin, args, { cwd, env, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS, signal } = {}) {
  if (signal?.aborted) return Promise.reject(new Error('discovery aborted'))
  return new Promise((resolve, reject) => {
    execCli(bin, args, { cwd, env, timeout: timeoutMs, maxBuffer: MAX_BUFFER_BYTES, windowsHide: true, signal }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = String(stderr || '')
        err.stdout = String(stdout || '')
        reject(err)
        return
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
}

function waitDelay(ms, signal) {
  if (signal?.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(t)
      signal?.removeEventListener?.('abort', done)
      resolve()
    }
    const t = setTimeout(done, ms)
    t.unref?.()
    signal?.addEventListener?.('abort', done, { once: true })
  })
}

export function parseClaudeInitModels(models, meta) {
  const out = []
  for (const entry of Array.isArray(models) ? models : []) {
    if (!entry || typeof entry !== 'object') continue
    const value = String(entry.value || '').trim()
    const resolved = String(entry.resolvedModel || '').trim()
    const id = resolved || value
    if (!id) continue
    const isDefault = value === 'default'
    const name = isDefault ? `${id} (默认)` : String(entry.displayName || id).trim()
    const m = normalizeDiscoveredModel({
      id,
      name,
      description: entry.description || '',
      reasoningEfforts: modelEfforts(entry),
      isDefault,
    }, meta)
    if (m) out.push(m)
  }
  return dedupeModels(out)
}

export function parseCodexModelsList(items, meta) {
  const out = []
  for (const entry of Array.isArray(items) ? items : []) {
    const m = normalizeDiscoveredModel(codexModelFields(entry), meta)
    if (m) out.push(m)
  }
  return dedupeModels(out)
}

export function parseCursorModelsOutput(stdout, meta) {
  const out = []
  for (const rawLine of stripAnsi(stdout).split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || /^(available|models|loading|fetching|usage|─|═|-+$)/i.test(line)) continue
    const dash = /^([A-Za-z0-9._:/[\]-]+)\s+-\s+(.+)$/.exec(line)
    const tab = !dash ? /^([A-Za-z0-9._:/[\]-]+)\t+(.+)$/.exec(line) : null
    const id = dash ? dash[1] : (tab ? tab[1] : (/^[A-Za-z0-9._:/[\]-]{2,}$/.test(line) ? line : ''))
    if (!id) continue
    const label = dash ? dash[2].trim() : (tab ? tab[2].trim() : id)
    const isDefault = /\((?:default|current)\)/i.test(label)
    const m = normalizeDiscoveredModel({ id, name: label, isDefault }, meta)
    if (m) out.push(m)
  }
  return dedupeModels(out)
}

export function parseOpencodeModelsPayload(payload, meta) {
  const out = []
  const providers = Array.isArray(payload?.providers)
    ? payload.providers
    : (Array.isArray(payload?.all) ? payload.all : (Array.isArray(payload) ? payload : []))
  for (const prov of providers) {
    const pid = String(prov?.id || '').trim()
    const modelsObj = prov?.models
    const entries = Array.isArray(modelsObj)
      ? modelsObj
      : (modelsObj && typeof modelsObj === 'object' ? Object.values(modelsObj) : [])
    for (const entry of entries) {
      const mid = String(entry?.id || '').trim()
      if (!mid) continue
      const fullId = pid && !mid.includes('/') ? `${pid}/${mid}` : mid
      const m = normalizeDiscoveredModel({
        id: fullId,
        name: entry?.name || mid,
        provider: pid,
        contextWindow: entry?.limit?.context || entry?.contextWindow,
        reasoningEfforts: modelEfforts(entry),
      }, meta)
      if (m) out.push(m)
    }
  }
  return dedupeModels(out)
}

export function parseAcpSessionModels(result, meta, { hasApiKey = false } = {}) {
  const r = result && typeof result === 'object' ? result : {}
  const cfgOptions = Array.isArray(r.configOptions) ? r.configOptions : []
  const effortOpt = cfgOptions.find(o => o && (o.id === 'reasoning_effort' || o.category === 'thought_level'))
  const sharedEfforts = normalizeEfforts(flattenAcpConfigOptions(effortOpt?.options))
  const rawLists = [
    ...(Array.isArray(r.models?.availableModels) ? r.models.availableModels : []),
    ...(Array.isArray(r._meta?.modelState?.availableModels) ? r._meta.modelState.availableModels : []),
  ]
  const modelOpt = cfgOptions.find(o => o && (o.id === 'model' || o.category === 'model'))
  const baseModels = acpBaseModels(meta?.engine, modelOpt, rawLists)
  if (baseModels) {
    return baseModels.map(m => normalizeDiscoveredModel({
      ...m, isDefault: m.id === modelOpt.currentValue,
    }, meta))
  }
  for (const opt of flattenAcpConfigOptions(modelOpt?.options)) {
    rawLists.push({
      id: opt.value,
      reasoningEfforts: modelEfforts(opt),
      name: opt.name,
      description: opt.description,
      ...(opt.group ? { provider: opt.group } : {}),
    })
  }
  const account = meta?.engine === 'dsh' ? dshAccountDefault(modelOpt, hasApiKey) : ''
  const currentId = account || String(r.models?.currentModelId || r._meta?.modelState?.currentModelId || modelOpt?.currentValue || '').trim()
  const out = []
  for (const entry of rawLists) {
    const m = normalizeDiscoveredModel(entry, meta)
    if (m) {
      if (currentId && m.id === currentId) m.isDefault = true
      out.push(m)
    }
  }
  // Config rows often repeat availableModels. Apply the engine fallback only after
  // merging them so an option without metadata cannot erase a model's own list.
  const merged = dedupeModels(out)
  if (sharedEfforts.length) {
    for (const m of merged) m.reasoningEfforts ??= sharedEfforts
  }
  return merged
}

function discoverClaudeInit(bin, meta, { cwd, env, timeoutMs, signal }) {
  if (signal?.aborted) return Promise.reject(new Error('discovery aborted'))
  return new Promise((resolve, reject) => {
    const child = spawnCli(bin, [
      '--print', '--verbose',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--permission-mode', 'plan',
    ], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let buf = ''
    let totalBytes = 0
    let stderr = ''
    let settled = false
    const onAbort = () => finish(new Error('discovery aborted'))
    const finish = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      killChild(child)
      err ? reject(err) : resolve(val)
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    const timer = setTimeout(() => finish(new Error(`claude initialize timed out after ${timeoutMs} ms`)), timeoutMs)
    timer.unref?.()
    child.stderr.on('data', c => { if (stderr.length < 4000) stderr += String(c) })
    child.stdout.on('data', chunk => {
      totalBytes += Buffer.byteLength(chunk)
      if (totalBytes > MAX_BUFFER_BYTES) {
        finish(new Error('claude initialize stdout exceeded buffer limit'))
        return
      }
      buf += String(chunk)
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        let msg
        try { msg = JSON.parse(trimmed) } catch { continue }
        if (msg.type === 'control_response' && msg.response?.request_id === 'ic-init') {
          if (msg.response?.subtype === 'error') {
            finish(new Error(String(msg.response?.error || stderr || 'claude initialize rejected')))
            return
          }
          finish(null, parseClaudeInitModels(msg.response?.response?.models, meta))
          return
        }
      }
    })
    child.once('error', finish)
    child.once('close', code => {
      finish(new Error(stderr.trim() || `claude initialize exited with code ${code}`))
    })
    child.stdin.on('error', () => {})
    child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'ic-init', request: { subtype: 'initialize' } }) + '\n')
  })
}

async function discoverCodexAppServer(bin, meta, { cwd, env, home, timeoutMs, signal }) {
  if (signal?.aborted) throw new Error('discovery aborted')
  try {
    const models = await new Promise((resolve, reject) => {
      const child = spawnCli(bin, ['app-server'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      let buf = ''
      let totalBytes = 0
      let stderr = ''
      let settled = false
      let reqId = 1
      let pages = 0
      const collected = []
      const onAbort = () => finish(new Error('discovery aborted'))
      const finish = (err, val) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
        killChild(child)
        err ? reject(err) : resolve(val)
      }
      signal?.addEventListener?.('abort', onAbort, { once: true })
      const timer = setTimeout(() => finish(new Error(`codex app-server timed out after ${timeoutMs} ms`)), timeoutMs)
      timer.unref?.()
      const requestModels = cursor => {
        reqId += 1
        const params = cursor ? { limit: 100, cursor } : { limit: 100 }
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: reqId, method: 'model/list', params }) + '\n')
      }
      child.stderr.on('data', c => { if (stderr.length < 4000) stderr += String(c) })
      child.stdout.on('data', chunk => {
        totalBytes += Buffer.byteLength(chunk)
        if (totalBytes > MAX_BUFFER_BYTES) {
          finish(new Error('codex app-server stdout exceeded buffer limit'))
          return
        }
        buf += String(chunk)
        const lines = buf.split('\n')
        buf = lines.pop() || ''
        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed) continue
          let msg
          try { msg = JSON.parse(trimmed) } catch { continue }
          if (msg.id === 1) {
            if (msg.error) { finish(new Error(msg.error.message || 'codex initialize error')); return }
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n')
            requestModels(null)
          } else if (msg.id === reqId && reqId >= 2) {
            if (msg.error) { finish(new Error(msg.error.message || 'codex model/list error')); return }
            const r = msg.result || {}
            const items = Array.isArray(r.data) ? r.data : (Array.isArray(r.models) ? r.models : [])
            collected.push(...items)
            pages += 1
            if (r.nextCursor && pages < 10) requestModels(r.nextCursor)
            else finish(null, parseCodexModelsList(collected, meta))
            return
          }
        }
      })
      child.once('error', finish)
      child.once('close', code => {
        finish(new Error(stderr.trim() || `codex app-server exited with code ${code}`))
      })
      child.stdin.on('error', () => {})
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'infinite-code-probe', version: VERSION } },
      }) + '\n')
    })
    return models
  } catch (err) {
    if (signal?.aborted) throw err
    const cls = classifyHarnessAvailability(err)
    if (cls.state === 'needs-auth' || cls.state === 'not-installed') throw err
    const cacheFile = join(env?.CODEX_HOME || join(home, '.codex'), 'models_cache.json')
    if (existsSync(cacheFile)) {
      try {
        const cached = JSON.parse(readDiscoveryFile(cacheFile))
        const parsed = parseCodexModelsList(cached?.models || cached?.data, meta)
        if (parsed.length) return parsed
      } catch {}
    }
    throw err
  }
}

// Hermes persists session/new even if the client immediately disconnects.
// The CLI config reader and named /models requests need no ACP session.
async function discoverHermesLocal(meta, bin, base, { selectCustom, readDefault, readRows }, options) {
  const models = []
  const rows = readRows?.() ?? {}
  // #131 Like build_model_state, the configured current model is always read: it stays beside every
  // listing, keeps its default mark when a row also lists it, and is restored when none does.
  const [custom, judged, fallback] = await Promise.all([
    selectCustom ? discoverHermesCustom(bin, base, selectCustom, options) : null,
    hermesCacheRows(bin, base, rows, options),
    readDefault ? hermesDefault(bin, readDefault(), options) : null,
  ])
  // #131 Only rows the installed Hermes would serve now count. Each judged row is reported with its
  // verdict, or 'unknown' with its stored write time when Hermes could not judge them.
  const ordinary = judged ? [...judged].filter(([, ids]) => ids) : []
  const cacheRows = new Map(Object.keys(rows).map(key => [key, judged
    ? { status: judged.get(key) ? 'served' : 'rejected' }
    : { status: 'unknown', at: typeof rows[key]?.at === 'number' ? rows[key].at : NaN }]))
  const named = custom?.named ?? new Map()
  // #131 Like build_model_state, an authoritatively empty named catalog removes every row of its
  // provider, including a canonical row of the same name and the current model.
  const empty = new Set([...named].filter(([, p]) => p.status === 'empty').map(([slug]) => slug))
  const emptied = provider => Boolean(provider) && (empty.has(provider.toLowerCase()) || empty.has('custom:' + provider.toLowerCase()))
  if (fallback) {
    const [source, name] = fallback
    const provider = source.toLowerCase() === 'auto' ? '' : source
    const id = provider ? `${provider}:${name}` : name
    if (!emptied(provider)) models.push(normalizeDiscoveredModel({ id, provider, name, autoProvider: !provider, isDefault: true }, meta))
  }
  for (const [source, ids] of [...ordinary, ...(custom?.rows ?? [])]) {
    // Hermes resolves "auto" at runtime. A literal prefix would pin the model to it.
    const provider = source.toLowerCase() === 'auto' ? '' : source
    if (emptied(provider)) continue
    for (const model of ids) {
      const id = provider ? `${provider}:${model}` : model
      models.push(normalizeDiscoveredModel({ id, provider, name: model }, meta))
    }
  }
  const incomplete = [...named.values()].some(p => !AUTHORITATIVE_STATUSES.has(p.status)) || !judged
  return {
    models: dedupeModels(models), namedProviders: named, cacheRows,
    configFailed: Boolean(custom?.configFailed),
    // Ordinary rows age out on Hermes' clock even when no file changes.
    revalidateHermes: Boolean(custom?.revalidate || custom?.configFailed || cacheRows.size),
    reason: custom?.configFailed || incomplete
      ? (judged ? '自定义供应商' : 'Hermes ') + '目录刷新不完整，保留已知模型，登录状态待会话验证'
      : '已读取 Hermes 模型目录，登录状态待会话验证',
  }
}

function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
    srv.once('error', reject)
  })
}

async function discoverOpencodeHttp(bin, meta, { cwd, env, timeoutMs, signal }) {
  if (signal?.aborted) throw new Error('discovery aborted')
  const port = await getFreeLoopbackPort()
  if (signal?.aborted) throw new Error('discovery aborted')
  const child = spawnCli(bin, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd, env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
  })
  let stderr = ''
  let spawnErr = null
  let activeAc = null
  const onAbort = () => {
    activeAc?.abort()
    killChild(child)
  }
  signal?.addEventListener?.('abort', onAbort, { once: true })
  child.stderr.on('data', c => { if (stderr.length < 4000) stderr += String(c) })
  child.once('error', e => { spawnErr = e })
  const deadline = Date.now() + timeoutMs
  try {
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('discovery aborted')
      if (spawnErr) throw spawnErr
      if (child.exitCode !== null) throw new Error(stderr.trim() || `opencode serve exited (${child.exitCode})`)
      const ac = new AbortController()
      activeAc = ac
      const t = setTimeout(() => ac.abort(), Math.min(2000, Math.max(200, deadline - Date.now())))
      t.unref?.()
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/model`, { signal: ac.signal })
        if (res.ok) {
          const json = await res.json()
          return parseOpencodeModelsPayload(json, meta)
        }
        await res.body?.cancel?.()
      } catch {} finally {
        clearTimeout(t)
        if (activeAc === ac) activeAc = null
      }
      await waitDelay(200, signal)
    }
    throw new Error(`opencode serve timed out after ${timeoutMs} ms`)
  } finally {
    signal?.removeEventListener?.('abort', onAbort)
    killChild(child)
  }
}

async function discoverAcpOptions(manifest, meta, { cwd, env, timeoutMs, binaryPath = '', signal, manual }) {
  if (signal?.aborted) return Promise.reject(new Error('discovery aborted'))
  const parseSession = result => parseAcpSessionModels(result, meta, { hasApiKey: Boolean(env?.DEEPSEEK_API_KEY) })
  const l = launchOf(manifest)
  const spec = detectSpecFor(manifest)
  // #229 The probe starts what the adapter would start (../launch-resolver.mjs): the CLI installed on this host in
  // place of an npx/uvx pin, and the local CLI handed to an ACP wrapper through its companion variable.
  const followed = resolveHarnessLaunch(manifest, { env })
  const local = l.via !== 'launch' && followed.source === 'local' && followed.found
  const useNativeDirect = Boolean(binaryPath && l.via === 'launch')
  const spawnCmd = local ? followed.command : useNativeDirect ? binaryPath : l.command
  const spawnArgs = local ? [...followed.args] : [...l.args]
  if (!spawnCmd) return []
  // A native Claude install alone must not trigger a package download for preview.
  if (spec?.discovery === 'claude-init' && l.via === 'npx' && !local) spawnArgs.unshift('--offline')
  // Native launches with explicit environment settings (Grok) must keep them during discovery as well.
  // Resolve the binary first so host-only overrides need not be passed on to the CLI.
  if (manifest.launch?.env) {
    const allow = manifest._meta?.['infinite-code']?.envAllowlist
    const inherited = allow ? Object.fromEntries(allow.filter(k => env[k] !== undefined).map(k => [k, env[k]])) : env
    env = { ...inherited, ...manifest.launch.env }
  }
  if (followed.companion) env = { ...env, [followed.companion.env]: followed.companion.path }
  const child = spawnCli(spawnCmd, spawnArgs, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let buf = ''
  let totalBytes = 0
  let stderr = ''
  let seq = 0
  let pending = null
  let failure = null
  let sessionId = ''
  let caps
  const late = Promise.withResolvers()
  const deadline = Date.now() + timeoutMs
  const remaining = () => Math.max(1, deadline - Date.now())
  const abort = () => pending?.reject(new Error('discovery aborted'))
  const fail = err => {
    failure = err
    pending?.reject(err)
  }
  // One outstanding request at a time. Cleanup has its own bounded budget after
  // timeout/abort so the child stays alive until close and delete have replied.
  async function request(method, params, { timeoutMs = remaining() } = {}) {
    if (failure) throw failure
    const id = ++seq
    const rpc = Promise.withResolvers()
    pending = { ...rpc, id }
    const timer = setTimeout(() => rpc.reject(new Error(`${manifest.id} ${method} timed out`)), timeoutMs)
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      return await rpc.promise
    } finally {
      clearTimeout(timer)
      pending = null
    }
  }
  child.once('error', fail)
  child.once('close', code => fail(new Error(stderr.trim() || `${manifest.id} exited with code ${code}`)))
  child.stdin.on('error', fail)
  child.stderr.on('data', c => { if (stderr.length < 4000) stderr += String(c) })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    if (failure) return
    totalBytes += Buffer.byteLength(chunk)
    if (totalBytes > MAX_BUFFER_BYTES) return fail(new Error(`${manifest.id} stdout exceeded buffer limit`))
    buf += chunk
    const lines = buf.split('\n')
    buf = lines.pop() || ''
    for (const line of lines) {
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg?.method === 'session/update' && msg.params?.update?.sessionUpdate === 'config_option_update'
        && Array.isArray(msg.params.update.configOptions)) late.resolve(msg.params.update.configOptions)
      if (!pending || msg?.method || msg?.id !== pending.id) continue
      if (msg.error) pending.reject(Object.assign(new Error(msg.error.message || 'ACP request failed'), { code: msg.error.code, data: msg.error.data }))
      else pending.resolve(msg.result || {})
    }
  })
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const init = await request('initialize', {
      protocolVersion: Number(manifest?._meta?.['infinite-code']?.acpProtocolVersion || 1),
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'infinite-code-probe', version: VERSION },
    })
    caps = init.agentCapabilities?.sessionCapabilities
    if (caps?.options) {
      // Preview is unstable. Reserve time for the explicit manual fallback.
      const budget = manual ? Math.ceil(remaining() / 2) : remaining()
      const preview = await request('session/options', { cwd: resolvePath(cwd) }, { timeoutMs: budget }).catch(() => null)
      const models = parseSession(preview)
      if (models.length) return models
    }
    if (signal?.aborted) throw new Error('discovery aborted')
    if (manual !== true) return []
    const result = await request('session/new', { cwd: probeDirectory(cwd), mcpServers: [] })
    sessionId = result.sessionId
    if (!sessionId) throw new Error('ACP session/new returned no sessionId')
    const models = parseSession(result)
    if (models.length) return models
    // Some agents send config_option_update immediately after the reply.
    const timer = setTimeout(() => late.resolve([]), Math.min(800, remaining()))
    try { return parseSession({ ...result, configOptions: await late.promise }) } finally { clearTimeout(timer) }
  } finally {
    signal?.removeEventListener('abort', abort)
    await releaseSession(request, caps, sessionId, { probe: true })
    killChild(child)
  }
}

export function discoveryStrategy(manifest) {
  const protocol = manifest?._meta?.['infinite-code']?.protocol || 'acp'
  return detectSpecFor(manifest)?.discovery || (protocol === 'acp' ? 'acp-options' : 'version-only')
}

export async function probeHarnessCatalog(manifest, {
  cwd = tmpdir(),
  env = process.env,
  home = homedir(),
  hermesHome,
  hermesRows,
  selectCustom,
  readDefault,
  readRows,
  confirmed = {},
  manual = false,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  signal,
  now = Date.now(),
  clock = () => Date.now(),
} = {}) {
  const metaInfo = manifest?._meta?.['infinite-code'] || {}
  const harness = String(manifest?.id || '').trim()
  const engine = String(metaInfo.engine || harness.replace(/-acp$/i, '')).trim()
  const l = launchOf(manifest)
  const native = resolveNativeBinary(manifest, { env, home, fallbackCommand: l.command })
  if (!native.found || !native.path) {
    return { ok: false, state: 'not-installed', reason: `未检测到本机命令 ${native.command || l.command || harness}`, stage: 'detect', models: [] }
  }
  const strategy = discoveryStrategy(manifest)
  const meta = { harness, engine }
  const probeCwd = existsSync(cwd) ? cwd : tmpdir()
  const manifestInitMs = Number(metaInfo.timeouts?.initializeMs || 0)
  const effectiveTimeoutMs = manifestInitMs > timeoutMs
    ? Math.min(45_000, manifestInitMs)
    : timeoutMs
  try {
    let models = []
    if (strategy === 'claude-init') {
      // Claude's ACP wrapper may support preview. Never open a session here:
      // the native control initialize remains a zero-session fallback.
      models = await discoverAcpOptions(manifest, meta, { cwd: probeCwd, env, timeoutMs: effectiveTimeoutMs, signal }).catch(() => [])
      if (!models.length) models = await discoverClaudeInit(native.path, meta, { cwd: probeCwd, env, timeoutMs: effectiveTimeoutMs, signal })
    } else if (strategy === 'codex-app-server') {
      models = await discoverCodexAppServer(native.path, meta, { cwd: probeCwd, env, home, timeoutMs: effectiveTimeoutMs, signal })
    } else if (strategy === 'hermes-local') {
      if (signal?.aborted) throw new Error('discovery aborted')
      const base = hermesHome === undefined ? resolveHermesDiscoveryHome({ env, home, cwd, args: l.args }) : hermesHome
      const local = { ok: Boolean(base), state: 'unknown', stage: 'local', binaryPath: native.path }
      if (!base) return { ...local, models, reason: '所选 Hermes profile 无效或不存在，未读取模型目录' }
      const snapshot = hermesRows === undefined
        ? authSnapshotFor(manifest, { env, home, cwd, hermesHome: base }) : { selectCustom, readDefault, readRows }
      const catalog = await discoverHermesLocal(meta, native.path, base, snapshot, { cwd: probeCwd, env, timeoutMs, signal, now, clock, confirmed })
      return { ...local, ...catalog }
    } else if (strategy === 'cursor-models') {
      const { stdout } = await execText(native.path, ['--list-models'], { cwd: probeCwd, env, timeoutMs: effectiveTimeoutMs, signal })
      models = parseCursorModelsOutput(stdout, meta)
    } else if (strategy === 'opencode-http') {
      models = await discoverOpencodeHttp(native.path, meta, { cwd: probeCwd, env, timeoutMs: effectiveTimeoutMs, signal })
    } else if (strategy === 'acp-options') {
      models = await discoverAcpOptions(manifest, meta, { cwd: probeCwd, env, timeoutMs: effectiveTimeoutMs, binaryPath: native.path, signal, manual })
      if (harness === 'dsh-acp') {
        const local = readDshLocalConfig({ env, home, meta })
        if (models.length) {
          const enriched = local.configFailed ? models : enrichDshModels(models, local)
          const localSet = new Set((local.models || []).map(m => m.id))
          return {
            ok: true,
            state: 'available',
            reason: '',
            stage: 'discovery',
            models: enriched,
            binaryPath: native.path,
            localIds: enriched.map(m => m.id).filter(mid => localSet.has(mid)),
            managedProviders: local.managedProviders || [],
          }
        }
        if (!manual) {
          if (local.configFailed) {
            return {
              ok: true,
              state: 'unknown',
              reason: 'DSH 本地模型配置读取失败，保留已知模型，登录状态待会话验证',
              stage: 'local',
              configFailed: true,
              models: [],
              managedProviders: [],
              binaryPath: native.path,
            }
          }
          if (local.hasConfig) {
            const normalizedLocal = dedupeModels(local.models.map(m => normalizeDiscoveredModel(m, meta)).filter(Boolean))
            return {
              ok: true,
              state: 'unknown',
              reason: normalizedLocal.length
                ? '已读取 DSH 本地模型配置，登录状态待会话验证'
                : '未在 DSH 本地配置中发现自定义模型，待手动刷新或首次会话',
              stage: 'local',
              models: normalizedLocal,
              managedProviders: local.managedProviders,
              binaryPath: native.path,
            }
          }
          return {
            ok: true,
            state: 'unknown',
            reason: '未取得模型预览，待手动刷新或首次会话',
            stage: 'preview',
            dshConfigAbsent: true,
            models: [],
            binaryPath: native.path,
          }
        }
      }
      if (!manual && !models.length) return { ok: true, state: 'unknown', reason: '未取得模型预览，待手动刷新或首次会话', stage: 'preview', models, binaryPath: native.path }
    } else {
      const versionArgs = Array.isArray(metaInfo.streamJson?.versionArgs) ? metaInfo.streamJson.versionArgs : ['--version']
      await execText(native.path, versionArgs, { cwd: probeCwd, env, timeoutMs: Math.min(timeoutMs, 6000), signal })
      // #58: `--version` confirms the CLI binary runs, not login/session readiness; keep state `unknown`.
      return { ok: true, state: 'unknown', reason: '已检测到本机 CLI，待首次会话或手动探活验证登录', stage: 'version', models: [], binaryPath: native.path }
    }
    return { ok: true, state: 'available', reason: '', stage: 'discovery', models, binaryPath: native.path }
  } catch (err) {
    const cls = classifyHarnessAvailability(err)
    return { ok: false, state: cls.state, reason: cls.reason, stage: 'discovery', models: [], binaryPath: native.path }
  }
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, filePath)
  } catch (err) {
    try { unlinkSync(tmp) } catch {}
    throw err
  }
}

// #131 Rows of a named provider that stopped answering are kept for at most Hermes' stale window,
// counted from the last scan that confirmed them.
export const HERMES_STALE_RETAIN_MS = HERMES_STALE_SERVE_S * 1000

function hermesSlug(modelId) {
  return modelId.startsWith('custom:') ? modelId.split(':', 2).join(':') : ''
}

const IDENTITY = /^[a-f0-9]{32}$/

/**
 * #131 Per named provider bookkeeping persisted with the Hermes entry: the aggregate identity of its
 * entries (`key`), the start of the window of kept rows that no entry claims (`since`) and, per endpoint
 * identity, the model IDs last confirmed for it and when (`entries[key] = { ids, at }`, ms). Unknown
 * shapes read as empty.
 */
export function namedRecords(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out = {}
  for (const [slug, rec] of Object.entries(value)) {
    if (!/^custom:[\w.-]+$/.test(slug) || !rec || typeof rec !== 'object' || Array.isArray(rec)) continue
    const entries = {}
    const raw = rec.entries && typeof rec.entries === 'object' && !Array.isArray(rec.entries) ? rec.entries : {}
    for (const [key, e] of Object.entries(raw)) {
      if (IDENTITY.test(key) && Number.isFinite(e?.at) && Array.isArray(e.ids)) entries[key] = { ids: e.ids.filter(id => typeof id === 'string'), at: e.at }
    }
    out[slug] = {
      ...(typeof rec.key === 'string' && IDENTITY.test(rec.key) && { key: rec.key }),
      ...(Number.isFinite(rec.since) && { since: rec.since }),
      entries,
    }
  }
  return out
}

/**
 * #131 Which previous rows a same-profile local scan keeps beside its own catalog, and the named
 * provider records it leaves behind.
 * - Named provider, per entry: a complete or authoritatively empty listing confirms its IDs and keeps
 *   nothing older. The confirmation is dated when that result was in hand (the entry's `confirmedAt`,
 *   else `doneAt`, when the scan returned), never when the scan began: a row Hermes wrote while the
 *   request was in flight is older than the listing that answered after it. Windows still use `now`.
 *   A failed or partial entry keeps the IDs last confirmed for the same endpoint identity until the
 *   stale window ends, unless Hermes wrote a newer row for it, which then stands as its confirmation.
 *   Rows no entry ever claimed (session reports, caches before #131) follow the whole
 *   provider: kept while it is not authoritative, its identity is unchanged, the window lasts and some
 *   failing entry has no newer row. An authoritatively empty entry keeps no row of its provider at all,
 *   whatever the other entries sharing its slug did. An unreadable configuration keeps every record and its rows.
 * - Ordinary row: the installed Hermes judges it on every scan, so a row it no longer serves is never
 *   carried over. Only IDs that sessions reported keep the general rule. While Hermes cannot judge,
 *   carried rows also end with Hermes' stale window counted from the row's own write time.
 * - Other rows survive only while the local files and installation are unchanged, or as reports of this
 *   installation made before its first local scan.
 */
export function retainHermesRows({ prev, previous, listed, named, cacheRows = new Map(), configFailed, unchanged, runtimeFirst, runtimeIds, now, doneAt = now }) {
  const kept = []
  const staleIds = []
  const before = namedRecords(prev.named)
  const records = {}
  const live = at => now - at < HERMES_STALE_RETAIN_MS
  const general = id => unchanged || (runtimeFirst && runtimeIds.has(id))
  if (configFailed) {
    // The configuration names no provider, so every known identity and window stays as it was.
    for (const [slug, rec] of Object.entries(before)) {
      records[slug] = { ...rec, entries: Object.fromEntries(Object.entries(rec.entries).filter(([, e]) => live(e.at))) }
    }
  } else {
    for (const [slug, provider] of named) {
      const entries = {}
      for (const e of provider.entries) {
        const confirmed = before[slug]?.entries[e.key]
        if (AUTHORITATIVE_STATUSES.has(e.status)) entries[e.key] = { ids: e.ids, at: Number.isFinite(e.confirmedAt) ? e.confirmedAt : doneAt }
        else if (e.rowNewer) entries[e.key] = { ids: e.ids, at: e.rowAt * 1000 }
        // Carried unchanged: the same object marks a confirmation whose IDs this scan may keep.
        else if (confirmed && live(confirmed.at)) entries[e.key] = confirmed
      }
      records[slug] = { key: provider.key, entries }
    }
  }
  function keepNamed(slug, provider, id) {
    // An authoritatively empty entry empties its whole provider, even beside a failing entry of the same
    // slug whose last confirmation is still live: Hermes drops the slug for it.
    if (!configFailed && provider?.status === 'empty') return false
    const name = id.slice(slug.length + 1)
    const rec = before[slug]
    const owners = Object.keys(rec?.entries || {}).filter(key => rec.entries[key].ids.includes(name))
    if (owners.length) return owners.some(key => records[slug]?.entries[key] === rec.entries[key])
    if (provider && AUTHORITATIVE_STATUSES.has(provider.status)) return false
    // Unknown owners come from caches written before #131.
    if (provider && rec?.key !== undefined && rec.key !== provider.key) return false
    // Rows only sessions reported were never confirmed by a scan. Their window starts now.
    const since = rec?.since ?? (prev.stage === 'runtime' ? now : prev.checkedAt)
    if (!live(since)) return false
    // Hermes listed every failing endpoint after this window began.
    const failing = provider?.entries.filter(e => !AUTHORITATIVE_STATUSES.has(e.status)) ?? []
    if (failing.length && failing.every(e => e.rowAt !== undefined && e.rowAt * 1000 > since)) return false
    records[slug] = { entries: {}, ...records[slug], since }
    return true
  }
  // The ordinary row a model ID came from, by the longest matching provider prefix.
  const rowOf = id => [...cacheRows.keys()].filter(key => key.toLowerCase() !== 'auto' && id.startsWith(key + ':'))
    .sort((a, b) => b.length - a.length).map(key => cacheRows.get(key))[0]
  for (const model of previous) {
    if (listed.has(model.id)) continue
    const slug = hermesSlug(model.id)
    const provider = slug ? named.get(slug) : undefined
    if (provider || (slug && configFailed)) {
      if (keepNamed(slug, provider, model.id)) {
        staleIds.push(model.id)
        kept.push(model)
      }
      continue
    }
    const row = rowOf(model.id)
    const keep = !row ? general(model.id)
      : row.status === 'unknown' ? general(model.id) && Number.isFinite(row.at) && live(row.at * 1000)
        : runtimeIds.has(model.id) && general(model.id)
    if (keep) kept.push(model)
  }
  return { kept, staleIds, named: records }
}

/**
 * #137 Whether a Hermes runtime catalog report may be recorded. The cached installation may keep reporting, even
 * while its command is missing mid-upgrade. Any other installation, including one reporting into an empty or
 * other-profile cache, must be the one installed now. A report that names no installation is not checked.
 */
export function acceptRuntimeReport(prev, report, currentBinaryId) {
  const reported = String(report?.binaryId || '')
  return !reported || reported === String(prev?.binaryId || '') || reported === String(currentBinaryId || '')
}

/**
 * #161 Merges a local DSH `cordis.patch.yml` (`llm-pi-ai`) catalog read with existing cached rows:
 * - On unreadable/corrupt config (`configFailed`), preserves the previous catalog and ownership intact.
 * - Updates/adds local `llm-pi-ai` models, carrying over cached efforts/contextWindow when omitted locally.
 * - Drops rows previously owned by `llm-pi-ai` (`prevLocalIds` / `prevLocalProviders` / `managedProviders`)
 *   that disappeared from the latest config, while preserving runtime-only models (e.g. `deepseek-account/*`).
 */
export function mergeDshLocalCatalog({
  previous = [],
  prevLocalIds = [],
  prevLocalProviders = [],
  localModels = [],
  managedProviders = [],
  configFailed = false,
} = {}) {
  const prevList = Array.isArray(previous) ? previous : []
  const prevIds = Array.isArray(prevLocalIds) ? prevLocalIds.filter(id => typeof id === 'string') : []
  const prevProviders = Array.isArray(prevLocalProviders) ? prevLocalProviders.filter(p => typeof p === 'string') : []
  if (configFailed) {
    return { models: prevList, localIds: prevIds, localProviders: prevProviders }
  }
  const nextLocal = Array.isArray(localModels) ? localModels : []
  const nextProviders = [...new Set((Array.isArray(managedProviders) ? managedProviders : []).filter(p => typeof p === 'string' && p))]
  const listed = new Set(nextLocal.map(m => m.id))
  const ownedIds = new Set(prevIds)
  const ownedProviders = new Set([...prevProviders, ...nextProviders])
  const prevById = new Map(prevList.map(m => [m.id, m]))
  const enrichedLocal = nextLocal.map(m => {
    const old = prevById.get(m.id)
    if (!old) return m
    return {
      ...m,
      ...(!m.description && old.description ? { description: old.description } : {}),
      ...(!m.contextWindow && old.contextWindow ? { contextWindow: old.contextWindow } : {}),
      ...(!m.reasoningEfforts?.length && old.reasoningEfforts?.length ? { reasoningEfforts: old.reasoningEfforts } : {}),
      ...(!m.defaultEffort && old.defaultEffort ? { defaultEffort: old.defaultEffort } : {}),
    }
  })
  const preserved = prevList.filter(old => {
    if (listed.has(old.id)) return false
    if (ownedIds.has(old.id)) return false
    if (old.provider && ownedProviders.has(old.provider)) return false
    return true
  })
  return {
    models: dedupeModels([...preserved, ...enrichedLocal]),
    localIds: enrichedLocal.map(m => m.id),
    localProviders: nextProviders,
  }
}

function dshBinaryStamp(path) {
  if (!path) return ''
  try {
    const real = realpathSync.native(path)
    const st = statSync(real, { bigint: true })
    return st.isFile() ? `${real}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : ''
  } catch {
    return ''
  }
}

export function createHarnessDiscoveryService({
  dataDir,
  registry = null,
  workspaceDir = tmpdir(),
  log = console,
  onChange = () => {},
  // #229 Called on every watch tick before the harnesses are sampled (the orchestrator compares each adapter's
  // installation there, so idle harnesses follow a local upgrade within one interval).
  onPoll = () => {},
  clock = () => Date.now(),
  env = process.env,
  home = homedir(),
  enabled = false,
  autoStartDelayMs = 3000,
  watchIntervalMs = DEFAULT_WATCH_INTERVAL_MS,
  minReprobeIntervalMs = Number(env.INFINITE_CODE_MIN_REPROBE_INTERVAL_MS),
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  concurrency = DEFAULT_CONCURRENCY,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  discoverFn = probeHarnessCatalog,
} = {}) {
  const cachePath = dataDir ? join(dataDir, 'model-catalog-cache.json') : ''
  const entries = new Map() // harnessId -> { state, reason, stage, checkedAt, authFingerprint, binaryPath, models }
  const probes = new Map() // One admission state per harness, shared by every caller.
  const hermesEfforts = new Map() // Profile hash -> choices reported by a real session.
  // #133 The one Hermes profile selection of this service (environment, home, workspace and launch arguments).
  // The catalog, its profile guard, and the orchestrator's quota reads and error hints all use it.
  function selectedHermes(manifest) {
    return resolveHermesProfile({ env, home, cwd: workspaceDir, args: launchOf(manifest).args })
  }
  function currentProfile(manifest) {
    return hermesProfileId(selectedHermes(manifest)?.home ?? null)
  }

  // Persist the populated picker view, but never merge inherited choices as model facts.
  function explicitModels(entry) {
    if (!entry?.inheritedIds?.length) return entry?.models || []
    const inherited = new Set(entry.inheritedIds)
    return entry.models.map(model => {
      if (!inherited.has(model.id)) return model
      const { reasoningEfforts, ...own } = model
      return own
    })
  }

  function currentProfileId(id) {
    const manifest = manifestFor(id)
    return manifest ? currentProfile(manifest) : ''
  }

  // Single profile-boundary invariant: inherited efforts are visible only for the
  // profile currently selected by Hermes. Explicit per-model efforts survive.
  function applyShared(id, entry) {
    const hermes = id === 'hermes-acp'
    const currentId = hermes ? currentProfileId(id) : ''
    const models = explicitModels(entry)
    if (hermes && (!currentId || entry.profileId !== currentId)) {
      return { ...entry, models, inheritedIds: [] }
    }
    const shared = hermes ? hermesEfforts.get(currentId) : undefined
    if (!shared) return { ...entry, models, inheritedIds: [] }
    const inheritedIds = []
    const applied = models.map(model => {
      if (model.reasoningEfforts?.length) return model
      inheritedIds.push(model.id)
      return { ...model, reasoningEfforts: shared }
    })
    return { ...entry, models: applied, inheritedIds }
  }

  function normalizeEntry(id, entry) {
    return applyShared(id, entry)
  }
  const minInterval = Number.isSafeInteger(minReprobeIntervalMs) && minReprobeIntervalMs > 0
    ? minReprobeIntervalMs : DEFAULT_MIN_REPROBE_INTERVAL_MS
  const abortController = new AbortController()
  let disposed = false
  let startTimer = null
  let watchTimer = null

  if (cachePath && existsSync(cachePath)) {
    try {
      const raw = JSON.parse(readFileSync(cachePath, 'utf8'))
      const legacy = raw?.version === LEGACY_CACHE_VERSION
      if ((legacy || raw?.version === CACHE_VERSION) && raw.entries && typeof raw.entries === 'object') {
        for (const [key, values] of Object.entries(raw.hermesEfforts || {})) {
          const levels = normalizeEfforts(values)
          if (/^[a-f0-9]{64}$/.test(key) && levels.length) hermesEfforts.set(key, levels)
        }
        for (const [id, rec] of Object.entries(raw.entries)) {
          if (!rec || typeof rec !== 'object' || !manifests().some(m => m.id === id)) continue
          const models = Array.isArray(rec.models)
            ? dedupeModels(rec.models.map(m => normalizeDiscoveredModel(m, { harness: id })).filter(Boolean))
            : []
          const hermes = id === 'hermes-acp'
          const dsh = id === 'dsh-acp'
          if (hermes && models.length && !/^[a-f0-9]{64}$/.test(rec.profileId || '')) continue
          const inheritedIds = hermes && Array.isArray(rec.inheritedIds) ? rec.inheritedIds : []
          entries.set(id, normalizeEntry(id, {
            state: String(rec.state || 'unknown'),
            reason: String(rec.reason || ''),
            stage: String(rec.stage || 'cache'),
            checkedAt: Number(rec.checkedAt || 0),
            authFingerprint: String(rec.authFingerprint || ''),
            binaryPath: String(rec.binaryPath || ''),
            ...(/^[a-f0-9]{64}$/.test(rec.installId || '') ? { installId: rec.installId } : {}),
            ...(hermes && {
              binaryId: String(rec.binaryId || ''),
              // #131 A version 2 entry predates the identity and age checks of its local rows. Naming no
              // local scan makes the next one revalidate every row, keeping only session reports.
              localBinaryId: rec.binaryId && !legacy ? String(rec.localBinaryId ?? rec.binaryId) : '',
              localIds: Array.isArray(rec.localIds) ? rec.localIds : [],
              // Older caches name no reporting installation. Their first local scan revalidates every row.
              runtimeIds: Array.isArray(rec.runtimeIds) ? rec.runtimeIds : [],
              staleIds: Array.isArray(rec.staleIds) ? rec.staleIds : [],
              named: legacy ? {} : namedRecords(rec.named),
            }),
            ...(dsh && {
              localIds: Array.isArray(rec.localIds) ? rec.localIds.filter(x => typeof x === 'string') : [],
              localProviders: Array.isArray(rec.localProviders) ? rec.localProviders.filter(x => typeof x === 'string') : [],
              binaryStamp: String(rec.binaryStamp || ''),
            }),
            profileId: hermes ? String(rec.profileId || '') : '',
            models: explicitModels({ models, inheritedIds }),
          }))
        }
      }
    } catch (err) {
      log?.warn?.('[discovery] ignored corrupt model-catalog-cache.json', { error: String(err?.message || err) })
    }
  }

  function persist() {
    if (!cachePath || disposed) return
    try {
      writeJsonAtomic(cachePath, { version: CACHE_VERSION, updatedAt: clock(), hermesEfforts: Object.fromEntries(hermesEfforts), entries: Object.fromEntries(entries) })
    } catch (err) {
      log?.warn?.('[discovery] failed writing model-catalog-cache.json', { error: String(err?.message || err) })
    }
  }

  function manifests() {
    return typeof registry?.list === 'function' ? registry.list() : []
  }

  function manifestFor(key) {
    return registry?.get?.(key) || registry?.byEngine?.(key) || manifests().find(m => m.id === key || m._meta?.['infinite-code']?.engine === key)
  }

  function observe(manifest) {
    const l = launchOf(manifest)
    const native = resolveNativeBinary(manifest, { env, home, fallbackCommand: l.command })
    // Use the same directory for the fingerprint and the local read.
    const hermesHome = native.found && native.spec?.discovery === 'hermes-local'
      ? (selectedHermes(manifest)?.home ?? null) : undefined
    const { fingerprint: fp, hermesRows, selectCustom, readDefault, readRows } = native.found
      ? authSnapshotFor(manifest, { env, home, cwd: workspaceDir, hermesHome }) : { fingerprint: '' }
    const profileId = hermesProfileId(hermesHome)
    const binaryId = native.found && manifest.id === 'hermes-acp' ? hermesBinaryId(native.path) : ''
    const dshStamp = native.found && manifest.id === 'dsh-acp' ? dshBinaryStamp(native.path) : ''
    // #229 The installation the next launch resolves to (the local CLI, an ACP wrapper's local companion CLI, or the
    // pin). '' while a local command is missing or being replaced, and with INFINITE_CODE_FOLLOW_LOCAL=0.
    let installId = ''
    try { installId = resolveHarnessLaunch(manifest, { env, home }).identity } catch {}
    return {
      binaryId, dshStamp, installId, found: native.found, path: native.path || '', command: native.command, fp,
      hermesHome, profileId, hermesRows, selectCustom, readDefault, readRows,
      key: `${native.found ? 1 : 0}:${native.path || ''}:${binaryId}:${dshStamp}:${fp}:${installId}`,
    }
  }

  // '' while the command is missing, for example mid-upgrade.
  function installedBinaryId(manifest) {
    return hermesBinaryId(resolveNativeBinary(manifest, { env, home, fallbackCommand: launchOf(manifest).command }).path)
  }

  function getEntry(harnessId) {
    const id = String(harnessId || '')
    const rec = entries.get(id)
    if (!rec) return null
    if (id !== 'hermes-acp') return rec
    const normalized = normalizeEntry(id, rec)
    if (summarySignature(normalized) === summarySignature(rec)
      && JSON.stringify(normalized.inheritedIds) === JSON.stringify(rec.inheritedIds)) return rec
    entries.set(id, normalized)
    return normalized
  }

  // #347 The record as it is kept, without comparing the selected Hermes profile on disk. For status rows only: they show
  // the state and the number of models, never the per-profile efforts getEntry() settles.
  function peekEntry(harnessId) {
    return entries.get(String(harnessId || '')) || null
  }

  function summarySignature(rec) {
    if (!rec) return ''
    return `${rec.binaryId || ''}|${rec.localBinaryId || ''}|${rec.state}|${rec.reason}|${JSON.stringify((rec.models || []).map(m => [m.id, m.reasoningEfforts]))}`
  }

  function probeState(id) {
    if (!probes.has(id)) probes.set(id, {})
    return probes.get(id)
  }

  function clearPending(state) {
    clearTimeout(state.timer)
    state.timer = null
    state.pending = false
  }

  function armPending(id, state) {
    if (disposed || !state.pending || state.inFlight || state.timer) return
    const remaining = state.installChanged ? 0 : Math.max(0, state.lastProbeAt + minInterval - clock())
    state.timer = setTimeout(() => {
      state.timer = null
      const manifest = manifestFor(id)
      // Sample again at admission so multiple changes coalesce and reversions cancel.
      if (!disposed && manifest) pollOne(manifest)
    }, Math.min(remaining, 2 ** 31 - 1))
    state.timer.unref?.()
  }

  // The only entry to discovery. A poll reports new work only. RPC and startup
  // callers may also join the existing promise or read the current cache.
  function requestProbe(manifest, { force = false, watch = false, onlyInstalled = false, revalidate = false } = {}) {
    const id = manifest.id
    const state = probeState(id)
    const obs = observe(manifest)
    const prev = getEntry(id)
    state.lastObserved ??= obs.key
    // A watch-only restart must also revalidate a pre-upgrade or config-drifted cache once.
    const dshDrifted = id === 'dsh-acp' && watch && state.lastProbeAt === undefined && prev
      && (prev.authFingerprint !== obs.fp || (obs.dshStamp && (prev.binaryStamp || '') !== obs.dshStamp))
    // #229 A catalog read from another installation is out of date, also across a kernel restart. Entries written
    // before #229 name no installation and are left to the checks above.
    const otherInstall = Boolean(obs.installId && prev?.installId && prev.installId !== obs.installId)
    // The installation changed while this service watched: the catalog of the replaced one must not wait out the
    // reprobe interval. A command that is merely missing (mid-upgrade) has no identity and changes nothing here.
    if (obs.installId && state.installId && state.installId !== obs.installId) state.installChanged = true
    if (obs.installId) state.installId = obs.installId
    const changed = state.lastObserved !== obs.key || dshDrifted || (watch && state.lastProbeAt === undefined
      && prev && ((obs.binaryId && prev.localBinaryId !== obs.binaryId) || otherInstall))
    const now = clock()
    if (!changed) {
      clearPending(state)
      state.installChanged = false
      // A named endpoint can change with no local edits, and an ordinary row ages out on Hermes' clock.
      // Let expired local entries through the normal in-flight, throttle and cache checks.
      const expiredCustom = (obs.selectCustom || obs.hermesRows?.length) && state.revalidateHermes !== false
        && prev?.stage === 'local' && now - prev.checkedAt >= cacheTtlMs
      if (watch && !expiredCustom) return null
    }

    // A missing command may just be mid-update. Keep the previous observation
    // and catalog until the same gate admits the change or the command returns.
    const manual = force === true
    const throttled = !state.installChanged && state.lastProbeAt !== undefined && now - state.lastProbeAt < minInterval
    if (state.inFlight || (!manual && throttled)) {
      if (changed) {
        state.pending = true
        armPending(id, state)
      }
      return null
    }

    if (!obs.found) {
      state.lastObserved = obs.key
      clearPending(state)
      if (onlyInstalled && !prev) return null
      const next = { state: 'not-installed', reason: `未检测到本机命令 ${obs.command || id}`, stage: 'detect', checkedAt: now, authFingerprint: '', binaryPath: '', models: [] }
      if (summarySignature(prev) !== summarySignature(next)) {
        entries.set(id, next)
        persist()
        try { onChange({ harnessId: id, entry: next }) } catch {}
      }
      return Promise.resolve(next)
    }

    if (!changed && manual && state.lastManualAt !== undefined && now - state.lastManualAt < MANUAL_DEBOUNCE_MS) return null
    if (!changed && !manual && !revalidate && prev && prev.binaryPath === obs.path && prev.authFingerprint === obs.fp
      && (prev.localBinaryId || '') === obs.binaryId
      && (id !== 'dsh-acp' || !obs.dshStamp || (prev.binaryStamp || '') === obs.dshStamp)
      && !otherInstall
      && now - prev.checkedAt < cacheTtlMs
      && ((prev.state !== 'unknown' && (prev.state !== 'available' || prev.models.length > 0)) || prev.stage === 'version' || prev.stage === 'preview' || prev.stage === 'local')) {
      if (id === 'hermes-acp' && prev.stage === 'local') state.hermesHome = obs.hermesHome
      return null
    }

    clearPending(state)
    state.lastObserved = obs.key
    state.lastProbeAt = now
    state.installChanged = false
    state.lastManualAt = manual ? now : undefined
    // Reserve the slot before even a synchronous discovery callback can re-enter.
    const { promise, resolve, reject } = Promise.withResolvers()
    state.inFlightManual = manual
    state.inFlight = promise.finally(() => {
      state.inFlight = null
      armPending(id, state)
    })
    runProbe(manifest, obs, now, manual).then(resolve, reject)
    return state.inFlight
  }

  async function runProbe(manifest, obs, now, manual) {
    const id = manifest.id
    // #131 Each named endpoint's last local confirmation in this profile, so an older Hermes row cannot
    // bring back what a later listing removed.
    const started = getEntry(id)
    const confirmed = id === 'hermes-acp' && started?.profileId === obs.profileId ? started.named || {} : {}
    const res = await discoverFn(manifest, {
      manual, cwd: workspaceDir, env, home, hermesHome: obs.hermesHome, hermesRows: obs.hermesRows, selectCustom: obs.selectCustom, readDefault: obs.readDefault,
      readRows: obs.readRows, confirmed, timeoutMs, signal: abortController.signal, now, clock,
    })
    // #131 Confirmations date from when results were in hand; scan windows and TTL keep `now`.
    const doneAt = clock()
    if (disposed) return null
    if (id === 'hermes-acp' && currentProfile(manifest) !== obs.profileId) return getEntry(id)
    const prev = getEntry(id)
    const hermes = id === 'hermes-acp'
    const dsh = id === 'dsh-acp'
    // Do not overwrite a newer runtime report with a probe started before the upgrade.
    if (hermes && prev?.binaryId && prev.binaryId !== obs.binaryId && installedBinaryId(manifest) !== obs.binaryId) return prev
    const sameProfile = hermes && prev && prev.profileId === obs.profileId
    const previous = hermes && !sameProfile ? [] : explicitModels(prev)
    const localIds = new Set(sameProfile ? prev.localIds : [])
    // IDs reported by processes of prev.binaryId, whether or not a local scan also lists them.
    // They never move to another installation, even when its local scan lists the same IDs.
    const runtimeIds = new Set(sameProfile && prev.binaryId === obs.binaryId ? prev.runtimeIds : [])
    let staleIds = []
    let named = sameProfile ? prev.named || {} : {}
    let dshLocalIds = dsh && Array.isArray(prev?.localIds) ? [...prev.localIds] : []
    let dshLocalProviders = dsh && Array.isArray(prev?.localProviders) ? [...prev.localProviders] : []
    const engine = String(manifest._meta?.['infinite-code']?.engine || id.replace(/-acp$/i, ''))
    let models = dedupeModels((res?.models || []).map(m => normalizeDiscoveredModel(m, { harness: id, engine })).filter(Boolean))
    const dshConfigRemoved = dsh && res?.stage === 'preview' && res?.dshConfigAbsent && (dshLocalIds.length > 0 || dshLocalProviders.length > 0)
    if (hermes) {
      if ((res?.state === 'error' || res?.stage === 'preview') && previous.length) {
        models = previous
        staleIds = previous.map(m => m.id)
      }
    } else if (dsh && (res?.stage === 'local' || dshConfigRemoved)) {
      const merged = mergeDshLocalCatalog({
        previous,
        prevLocalIds: dshLocalIds,
        prevLocalProviders: dshLocalProviders,
        localModels: dshConfigRemoved ? [] : models,
        managedProviders: dshConfigRemoved ? [] : (Array.isArray(res?.managedProviders) ? res.managedProviders : []),
        configFailed: Boolean(res?.configFailed),
      })
      models = merged.models
      dshLocalIds = merged.localIds
      dshLocalProviders = merged.localProviders
    } else if ((res?.state === 'error' || res?.stage === 'preview' || (res?.state !== 'not-installed' && !models.length)) && previous.length) {
      // Failed, timed-out, preview, version-only, or empty probes never wipe a valid cached catalog.
      models = previous
    } else if (dsh && res?.stage === 'discovery' && models.length) {
      const listed = new Set(models.map(m => m.id))
      dshLocalIds = Array.isArray(res.localIds)
        ? res.localIds.filter(mid => listed.has(mid))
        : dshLocalIds.filter(mid => listed.has(mid))
      if (Array.isArray(res.managedProviders)) dshLocalProviders = [...new Set(res.managedProviders)]
    }
    // A local read may lack effort levels and models learned during real sessions.
    if (hermes && res?.stage === 'local') {
      const state = probeState(id)
      const sampled = models.map(m => m.id)
      named = {}
      if (res.ok && obs.profileId) {
        if (sameProfile) {
          // A changed local catalog invalidates old rows, not session choices for surviving IDs.
          const efforts = new Map(previous.map(m => [m.id, m.reasoningEfforts]))
          for (const model of models) {
            const levels = efforts.get(model.id)
            if (levels?.length) model.reasoningEfforts ??= levels
          }
        }
        // Another profile keeps nothing, but this scan still records its own confirmations.
        const kept = retainHermesRows({
          prev: sameProfile ? prev : {}, previous, runtimeIds, now, doneAt, listed: new Set(sampled),
          named: res.namedProviders instanceof Map ? res.namedProviders : new Map(),
          cacheRows: res.cacheRows instanceof Map ? res.cacheRows : new Map(),
          configFailed: Boolean(res.configFailed),
          unchanged: sameProfile && prev.localBinaryId === obs.binaryId && prev.authFingerprint === obs.fp,
          // A new process can report before the first local scan of that installation.
          runtimeFirst: sameProfile && prev.binaryId === obs.binaryId && prev.localBinaryId !== obs.binaryId,
        })
        staleIds = kept.staleIds
        named = kept.named
        models = dedupeModels([...models, ...kept.kept], { preferFirstEfforts: true })
      }
      if (res.ok) {
        localIds.clear()
        for (const modelId of [...sampled, ...staleIds]) localIds.add(modelId)
      }
      state.hermesHome = obs.hermesHome
      state.revalidateHermes = res.revalidateHermes
    }
    const next = normalizeEntry(id, {
      state: String(res?.state || (res?.ok ? 'available' : 'error')),
      reason: String(res?.reason || ''),
      stage: String(res?.stage || 'discovery'),
      checkedAt: now,
      authFingerprint: obs.fp,
      binaryPath: String(res?.binaryPath || obs.path || ''),
      ...(obs.installId ? { installId: obs.installId } : {}),
      ...(hermes && {
        binaryId: obs.binaryId, localBinaryId: obs.binaryId, localIds: [...localIds], staleIds, named,
        runtimeIds: [...runtimeIds].filter(modelId => models.some(m => m.id === modelId)),
      }),
      ...(dsh && {
        localIds: dshLocalIds,
        localProviders: dshLocalProviders,
        binaryStamp: obs.dshStamp,
      }),
      ...(obs.profileId ? { profileId: obs.profileId } : {}),
      models,
    })
    entries.set(id, next)
    persist()
    if (summarySignature(prev) !== summarySignature(next)) {
      try { onChange({ harnessId: id, entry: next, source: 'probe' }) } catch {}
    }
    return next
  }

  async function refreshOne(idOrEngine, options = {}) {
    if (disposed) return null
    const manifest = manifestFor(String(idOrEngine || '').trim())
    if (!manifest) return null
    const state = probeState(manifest.id)
    const task = requestProbe(manifest, options)
    if (task) return task
    if (options.force === true && state.inFlight && !state.inFlightManual && discoveryStrategy(manifest) === 'acp-options') {
      // A preview can return cached models even when the agent had no options.
      // Only manual callers join the follow-up, through the usual admission gate.
      state.manualFallback ??= state.inFlight.then(entry => {
        if (disposed || (entry?.stage !== 'preview' && entry?.state === 'available' && entry.models.length)) return entry
        return requestProbe(manifest, options) || state.inFlight || getEntry(manifest.id)
      }).finally(() => { state.manualFallback = null })
      return state.manualFallback
    }
    return state.inFlight || getEntry(manifest.id)
  }

  async function refreshAll({ force = false, onlyInstalled = true, revalidate = false } = {}) {
    if (disposed) return []
    const targets = manifests()
    const results = []
    const limit = Math.max(1, Math.min(8, Number(concurrency) || DEFAULT_CONCURRENCY))
    let cursor = 0
    const worker = async () => {
      while (!disposed && cursor < targets.length) {
        const cur = targets[cursor++]
        try {
          const entry = await refreshOne(cur.id, { force, onlyInstalled, revalidate })
          if (entry && (!onlyInstalled || entry.state !== 'not-installed')) results.push({ id: cur.id, entry })
        } catch (err) {
          log?.warn?.('[discovery] probe error', { harness: cur.id, error: String(err?.message || err) })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, targets.length) }, worker))
    return results
  }

  function pollOne(manifest) {
    const task = requestProbe(manifest, { watch: true })
    if (!task) return false
    task.catch(err => {
      log?.warn?.('[discovery] auth-change reprobe failed', { harness: manifest.id, error: String(err?.message || err) })
    })
    return true
  }

  function pollAuthChanges() {
    if (disposed) return []
    try { onPoll() } catch (err) { log?.warn?.('[discovery] poll hook failed', { error: String(err?.message || err) }) }
    return manifests().filter(pollOne).map(m => m.id)
  }

  function start() {
    if (!enabled || disposed) return
    for (const m of manifests()) probeState(m.id).lastObserved ??= observe(m).key
    if (autoStartDelayMs >= 0) {
      startTimer = setTimeout(() => {
        startTimer = null
        void refreshAll({ force: false, onlyInstalled: true })
      }, autoStartDelayMs)
      startTimer.unref?.()
    }
    if (watchIntervalMs > 0) {
      watchTimer = setInterval(pollAuthChanges, watchIntervalMs)
      watchTimer.unref?.()
    }
  }

  function getCachedModels({ harness = '' } = {}) {
    const filter = String(harness || '').trim()
    const filterBase = filter.replace(/-acp$/i, '')
    const out = []
    for (const [id, rec] of entries.entries()) {
      if (filter) {
        const m = registry?.get?.(id)
        const engine = String(m?._meta?.['infinite-code']?.engine || id.replace(/-acp$/i, ''))
        if (id !== filter && engine !== filter && engine !== filterBase) continue
      }
      if (getEntry(id)) out.push(...rec.models)
    }
    return dedupeModels(out)
  }

  function recordExternalModels(harnessId, engine, rawModels, report = {}) {
    const id = String(harnessId || '').trim()
    if (disposed || !id || !Array.isArray(rawModels)) return
    const hermes = id === 'hermes-acp'
    const dsh = id === 'dsh-acp'
    const profileId = hermes ? currentProfile(manifestFor(id)) : ''
    if (hermes && report.profileId !== undefined && (!profileId || report.profileId !== profileId)) return
    const cached = getEntry(id)
    const prev = hermes && report.profileId && cached?.profileId !== profileId ? null : cached
    // One gate before any effort, catalog or cache update.
    if (hermes && !acceptRuntimeReport(prev, report, report.binaryId ? installedBinaryId(manifestFor(id)) : '')) return
    const binaryId = (hermes && report.binaryId) || prev?.binaryId || ''
    const replaced = hermes && report.binaryId && prev && binaryId !== prev.binaryId
    const hasShared = Object.hasOwn(report, 'sharedEfforts')
    const shared = profileId && hasShared ? normalizeEfforts(report.sharedEfforts) : null
    const previousShared = profileId ? hermesEfforts.get(profileId) : undefined
    const sharedChanged = hasShared && JSON.stringify(shared || []) !== JSON.stringify(previousShared || [])
    if (sharedChanged) {
      if (shared?.length) hermesEfforts.set(profileId, shared)
      else hermesEfforts.delete(profileId)
    }
    const normalized = dedupeModels(rawModels.map(m => normalizeDiscoveredModel(m, { harness: id, engine })).filter(Boolean))
    if (!normalized.length && !sharedChanged && !replaced) return
    // Keep local rows until their own scan completes, without letting the new
    // process make the previous installation's local snapshot look fresh.
    const localIds = new Set(prev?.localIds)
    let previous = explicitModels(prev)
    if (replaced) previous = previous.filter(m => localIds.has(m.id))
    // A new installation starts its own runtime set. Its rows survive the local scan that follows.
    const runtimeIds = new Set(replaced ? [] : prev?.runtimeIds)
    for (const model of normalized) runtimeIds.add(model.id)
    let dshLocalIds = dsh && Array.isArray(prev?.localIds) ? [...prev.localIds] : []
    let dshLocalProviders = dsh && Array.isArray(prev?.localProviders) ? [...prev.localProviders] : []
    let merged
    let staleDshProcess = false
    if (!hermes && report.authoritative === true && normalized.length) {
      const prevById = new Map(previous.map(m => [m.id, m]))
      const enriched = normalized.map(m => {
        const old = prevById.get(m.id)
        if (!old) return m
        const efforts = (prev?.stage === 'discovery' && old.reasoningEfforts?.length)
          ? old.reasoningEfforts
          : (m.reasoningEfforts?.length ? m.reasoningEfforts : old.reasoningEfforts)
        return {
          ...m,
          ...(!m.description && old.description ? { description: old.description } : {}),
          ...(!m.contextWindow && old.contextWindow ? { contextWindow: old.contextWindow } : {}),
          ...(efforts?.length ? { reasoningEfforts: efforts } : {}),
          ...(!m.defaultEffort && old.defaultEffort ? { defaultEffort: old.defaultEffort } : {}),
        }
      })
      const dshLocal = dsh ? readDshLocalConfig({ env, home, meta: { harness: id, engine: engine || 'dsh' } }) : null
      const managedSet = new Set(dshLocal?.hasConfig && !dshLocal.configFailed ? dshLocal.managedProviders : [])
      const localIdSet = new Set(dshLocal?.hasConfig && !dshLocal.configFailed ? (dshLocal.models || []).map(m => m.id) : [])
      const hasRemovedLocalModel = Boolean(
        dsh && managedSet.size
        && enriched.some(m => m.provider && managedSet.has(m.provider) && !localIdSet.has(m.id)),
      )
      staleDshProcess = Boolean(
        dsh && (
          (report.authFingerprint && prev?.authFingerprint && report.authFingerprint !== prev.authFingerprint
            && (dshLocalIds.length || dshLocalProviders.length))
          || hasRemovedLocalModel
        ),
      )
      if (staleDshProcess) {
        // An older dsh process started before the current disk config: learn non-local rows
        // without resurrecting removed local models or dropping newly added ones.
        const ownedIds = new Set(dshLocalIds)
        const ownedProviders = new Set([...dshLocalProviders, ...managedSet])
        const currentLocal = previous.filter(m => ownedIds.has(m.id) || (m.provider && ownedProviders.has(m.provider)))
        const nonLocalReported = enriched.filter(m => !ownedIds.has(m.id) && !(m.provider && ownedProviders.has(m.provider)))
        merged = dedupeModels([...nonLocalReported, ...currentLocal], { preferFirstEfforts: true })
      } else {
        let nextModels = enriched
        if (dsh && dshLocal && !dshLocal.configFailed) {
          nextModels = enrichDshModels(enriched, dshLocal)
          dshLocalIds = nextModels.map(m => m.id).filter(mid => localIdSet.has(mid))
          if (dshLocal.hasConfig) dshLocalProviders = [...new Set(dshLocal.managedProviders)]
        }
        merged = dedupeModels(nextModels, { preferFirstEfforts: true })
      }
    } else {
      merged = dedupeModels([...previous, ...normalized], { preferFirstEfforts: !hermes })
    }
    const next = normalizeEntry(id, {
      state: prev?.state || 'unknown',
      reason: prev?.reason || '',
      stage: prev?.stage || 'runtime',
      checkedAt: prev?.checkedAt || 0,
      authFingerprint: prev?.authFingerprint || '',
      binaryPath: prev?.binaryPath || '',
      ...(prev?.installId ? { installId: prev.installId } : {}),
      ...(hermes && {
        binaryId, localBinaryId: prev?.localBinaryId || '',
        localIds: [...localIds], runtimeIds: [...runtimeIds], staleIds: prev?.staleIds || [], named: prev?.named || {},
      }),
      ...(dsh && {
        localIds: dshLocalIds,
        localProviders: dshLocalProviders,
        binaryStamp: prev?.binaryStamp || '',
      }),
      ...(profileId ? { profileId } : {}),
      models: merged,
    })
    // A known row can still gain runtime ownership without changing the picker.
    const sigChanged = !prev || summarySignature(prev) !== summarySignature(next)
    if (!sharedChanged && !sigChanged
      && JSON.stringify(prev.inheritedIds) === JSON.stringify(next.inheritedIds)
      && JSON.stringify(prev.runtimeIds) === JSON.stringify(next.runtimeIds)
      && (!dsh || (JSON.stringify(prev.localIds) === JSON.stringify(next.localIds)
        && JSON.stringify(prev.localProviders) === JSON.stringify(next.localProviders)))) return { stale: staleDshProcess }
    entries.set(id, next)
    persist()
    if (report.emitChange === true && sigChanged) {
      try { onChange({ harnessId: id, entry: next, source: 'runtime' }) } catch {}
    }
    return { stale: staleDshProcess }
  }

  function dispose() {
    disposed = true
    for (const state of probes.values()) clearPending(state)
    abortController.abort()
    if (startTimer) { clearTimeout(startTimer); startTimer = null }
    if (watchTimer) { clearInterval(watchTimer); watchTimer = null }
  }

  return {
    start,
    dispose,
    getEntry,
    peekEntry,
    refreshOne,
    refreshAll,
    pollAuthChanges,
    getCachedModels,
    recordExternalModels,
    isProbing: id => Boolean(probes.get(String(id || ''))?.inFlight),
    // #133 { home, name } of the Hermes profile the catalog reads now, or null (unknown). Without a registered
    // hermes-acp manifest the launch carries no profile flag.
    hermesProfile: () => selectedHermes(manifestFor('hermes-acp')),
  }
}
