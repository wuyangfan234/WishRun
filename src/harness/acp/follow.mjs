// #229 Follow the CLI installed on this host: one ACP adapter instance per installation.
//
// An ACP process keeps the code it was started from, and before #229 so did the kernel: the launch was resolved once
// per kernel start, an npx distribution ran its pin, and only Hermes recycled its process after an upgrade, and only
// once every session held on it had been released (#137), which a long-lived chief session never does.
//
// The follower wraps the single-process adapter (./adapter.mjs) and owns the answer to "which installation do calls
// go to". It resolves the launch again (../launch-resolver.mjs) before every call that starts work and on the
// discovery poll. When the installation identity differs from the one the current instance was created for:
//   1. a new instance is created for the new installation and becomes current. Every call that starts work (start,
//      detect, session/new|load|resume, prompt, compact, set_config_option, probes) goes to it from that moment;
//   2. the previous instance is superseded: it advertises nothing, hands every session that has nothing on the wire to
//      the current instance (restored there by ACP session id on its next call, as after a process restart), and keeps
//      only the turns already in flight and the stops owed for them. Their cancel, permission answers and replies stay
//      with the process that runs them;
//   3. once nothing of it is on the wire its process is stopped (stdin EOF, exitGraceMs, SIGTERM, SIGKILL), and the
//      instance is dropped when it holds no stop. A stop is still released only by the original reply or the user's
//      acknowledgement (#130), on the instance that owns it; the session is handed over afterwards;
//   4. the new installation is started right away when the old one was in use (preflight: spawn + initialize), so a
//      version that cannot start, needs a login or speaks another protocol shows up as the harness state with its own
//      reason. Nothing falls back to the old installation: a call on a broken new version fails with that reason.
// A local command that disappears (an installer removes the old binary before writing the new one) is not a new
// installation: the current instance stays for INSTALL_MISSING_GRACE_MS, so an upgrade in progress never flips the
// harness to its npx pin or to "not installed" in between.
import { cliInstallVersion, companionVersionId } from '../cli-version.mjs'
import { followLocalEnabled, resolveHarnessLaunch } from '../launch-resolver.mjs'
import { sumAutoModeClassifierMetrics } from './auto-mode-classifier.mjs'

export const INSTALL_MISSING_GRACE_MS = 60_000

const short = id => (id ? String(id).slice(0, 12) : '')

/**
 * @param {object} opts the options of createSingleAcpAdapter, plus:
 * @param {(opts: object) => object} opts.createInstance  the single-process adapter factory
 * @param {(manifest: object) => object} opts.resolveManifest  resolveAcpManifest
 * @param {number} [opts.installMissingGraceMs]
 * @param {() => number} [opts.now]
 * @param {string} [opts.home]  home directory the local CLI is looked up under (default: the user's)
 */
export function createFollowingAcpAdapter({ createInstance, resolveManifest, installMissingGraceMs = INSTALL_MISSING_GRACE_MS, now = Date.now, home, ...opts }) {
  const { manifest, log = console } = opts
  const base = resolveManifest(manifest) // static fields only: id, env allowlist, timeouts
  const hermes = base.id === 'hermes-acp' || base.engine === 'hermes'
  const follow = followLocalEnabled({ ...process.env, ...(opts.env || {}) })
  const updateListeners = new Set()
  const stopListeners = new Set()
  const catalogListeners = new Set()
  const followListeners = new Set()
  const retiring = new Set()
  const owners = new Map() // kernel session id -> the instance holding it (absent = current)
  let current = null
  let disposed = false
  let missingSince = 0
  let switches = 0
  let lastSwitch = null
  let seqBase = 0
  let lastCatalog = null
  let catalogReprobe = typeof opts.reprobeCatalog === 'function' ? opts.reprobeCatalog : null
  let nextSeq = 0
  let retiredAutoModeMetrics = sumAutoModeClassifierMetrics([])

  // The environment the child would see, for resolving which CLI it runs (same merge as the adapter's childEnv).
  function resolutionEnv() {
    const picked = {}
    if (base.envAllowlist) for (const k of base.envAllowlist) if (process.env[k] !== undefined) picked[k] = process.env[k]
    const configured = { ...picked, ...base.env, ...(opts.env || {}) }
    // Variables outside an allowlist never reach the child, but they do say what the user chose on this host
    // (PATH, an explicit companion path), so resolution reads the whole environment.
    return { ...process.env, ...configured }
  }

  function resolveLaunch() {
    return resolveHarnessLaunch(manifest, { env: resolutionEnv(), follow, ...(home ? { home } : {}) })
  }

  // Hermes keeps resolving its own command at spawn (profile-specific environment); every other harness is launched
  // exactly as resolved here.
  function manifestFor(launch) {
    if (!follow || hermes || !launch.command || (launch.source === 'local' && !launch.found)) return manifest
    return { ...manifest, launch: { command: launch.command, args: [...launch.args], env: { ...launch.env } } }
  }

  // What an instance runs, for people. The CLI's version where it is known without asking the process: its npm
  // package, Hermes' install stamp, the pin, or the `--version` recorded for the status rows (#158). An ACP wrapper is
  // named by the CLI it was handed, never by the wrapper's own version. Else what the process said at initialize,
  // else a short form of the installation identity. `capture` may run only while the host still resolves to this
  // instance's installation: the recorded `--version` belongs to the file as it is now.
  function capture(inst) {
    const l = inst.launch
    inst.cliVersion ||= String(l.version || (l.binaryPath ? cliInstallVersion(base.id, l.binaryPath) : '') || '')
    if (l.companion) inst.companionVersion ||= String(l.companion.version || cliInstallVersion(companionVersionId(base.id), l.companion.path) || '')
  }
  const versionOf = inst => inst.launch.companion
    ? inst.companionVersion
    : inst.cliVersion || String(inst.adapter.agentInfo?.version || inst.startedVersion || '')
  const labelOf = inst => versionOf(inst) || (inst.identity ? `安装 ${short(inst.identity).slice(0, 8)}` : inst.launch.source === 'pin' ? inst.launch.package : '未知版本')

  function notifyFollow() {
    for (const fn of followListeners) { try { fn(status()) } catch (err) { log.warn?.('[acp] follow listener failed', { error: String(err?.message || err) }) } }
  }

  function makeInstance(launch) {
    const inst = {
      seq: ++nextSeq, launch, identity: launch.identity, createdAt: now(), supersededAt: 0, calls: 0, started: false,
      running: new Map(), // kernel session id -> Set<Promise> of public calls still running here
      preflight: null, preflightPromise: null, preflightSeq: 0, startedVersion: '', cliVersion: '', companionVersion: '', retired: false, gone: false, adapter: null,
    }
    capture(inst)
    inst.adapter = createInstance({ ...opts, manifest: manifestFor(launch), ...(catalogReprobe ? { reprobeCatalog: catalogReprobe } : {}) })
    inst.adapter.onUpdate(event => {
      for (const fn of updateListeners) { try { fn(event) } catch (err) { log.warn?.('[acp] update listener failed', { error: String(err?.message || err) }) } }
    })
    inst.adapter.onStopChange(info => {
      let persisted = true
      for (const fn of stopListeners) {
        try { if (fn(info) === false) persisted = false } catch (err) { persisted = false; log.warn?.('[acp] stop listener failed', { error: String(err?.message || err) }) }
      }
      // A released stop may be the last thing a superseded instance was kept for.
      if (inst !== current) queueMicrotask(() => sweep(inst))
      return persisted
    })
    const forward = report => {
      // A superseded instance reports nothing: its catalog belongs to the replaced installation.
      if (inst !== current) return
      lastCatalog = typeof report?.seq === 'number' ? { ...report, seq: seqBase + report.seq } : report
      for (const fn of catalogListeners) { try { fn(lastCatalog) } catch { log.warn?.('[acp] catalog listener failed') } }
    }
    ;(inst.adapter.onHermesCatalog || inst.adapter.onCatalog)?.call(inst.adapter, forward)
    return inst
  }

  current = makeInstance(resolveLaunch())

  // Hand over what a superseded instance no longer needs, stop its process once nothing is on the wire, drop it once
  // it holds nothing.
  function sweep(inst) {
    if (disposed || inst === current || !retiring.has(inst)) return
    const released = inst.adapter.releaseIdleSessions(sid => inst.running.has(sid))
    for (const [sid, record] of released) {
      // Named when the session is restored: by then the new installation has usually said what it is.
      if (current.adapter.adoptSession(sid, { ...record, handover: labelOf(inst), handoverTo: () => labelOf(current) })) owners.set(sid, current)
      else if (owners.get(sid) === inst) owners.delete(sid)
    }
    if (inst.calls || !inst.adapter.quiescent()) return
    if (!inst.retired) {
      inst.retired = true
      const pid = inst.adapter.pid
      Promise.resolve(inst.adapter.retireProcess('local install changed'))
        .catch(err => log.warn?.(`[acp] ${base.id}: stopping the process of the replaced install failed`, { error: String(err?.message || err) }))
        .then(() => {
          inst.gone = true
          if (pid) log.info?.(`[acp] ${base.id}: process of the replaced install stopped`, { pid, version: labelOf(inst) })
          sweep(inst)
        })
      return
    }
    if (inst.gone && inst.adapter.holdsNothing()) {
      retiring.delete(inst)
      if (typeof inst.adapter.autoModeClassifierMetrics === 'function') {
        retiredAutoModeMetrics = sumAutoModeClassifierMetrics([retiredAutoModeMetrics, inst.adapter.autoModeClassifierMetrics()])
      }
      for (const [sid, owner] of owners) if (owner === inst) owners.delete(sid)
      Promise.resolve(inst.adapter.dispose()).catch(() => {})
      notifyFollow()
    }
  }

  function rotate(launch, reason) {
    const prev = current
    prev.supersededAt = now()
    prev.startedVersion = String(prev.adapter.agentInfo?.version || '')
    seqBase += (Number(prev.adapter.catalogSeq) || 0) + 1
    prev.adapter.supersede()
    current = makeInstance(launch)
    lastCatalog = null
    switches += 1
    lastSwitch = { at: prev.supersededAt, reason, from: labelOf(prev), to: current }
    retiring.add(prev)
    log.info?.(`[acp] ${base.id}: ${reason} (${lastSwitch.from} → ${labelOf(current)}); new ACP calls use the new install`, {
      from: short(prev.identity), to: short(current.identity), oldPid: prev.adapter.pid || null,
      source: current.launch.source, command: current.launch.command,
    })
    const inUse = prev.started
    sweep(prev)
    // Preflight: the old install was in use, so show now whether the new one starts.
    if (inUse) preflight(current)
    notifyFollow()
  }

  const instStarted = inst => Boolean(inst.adapter.agentInfo || inst.adapter.health?.()?.state === 'available')

  // #236 Once the current installation genuinely starts or completes a call, clear an earlier failed (or still
  // pending) preflight and notify listeners so get-state and the UI drop the red badge immediately. Superseded
  // instances never touch current's preflight, and an installation that never ran preflight stays null.
  function confirmPreflight(inst, via, info = null) {
    if (disposed || inst !== current || !inst.preflight || inst.preflight.state === 'ok') return false
    const prevState = inst.preflight.state
    inst.preflightSeq += 1
    inst.preflight = { state: 'ok', at: now(), error: '' }
    const reported = String(info?.version || inst.adapter.agentInfo?.version || '')
    if (prevState === 'failed') {
      log.info?.(`[acp] ${base.id}: new install recovered (${via}); clearing failed preflight`, { version: labelOf(inst), reported, pid: inst.adapter.pid || null })
    } else {
      log.info?.(`[acp] ${base.id}: new install started (preflight ok)`, { version: labelOf(inst), reported, pid: inst.adapter.pid || null })
    }
    notifyFollow()
    return true
  }

  function failPreflight(inst, err, expectedSeq = null) {
    if (disposed || inst !== current || err?.superseded || !inst.preflight) return false
    if (expectedSeq !== null && expectedSeq !== inst.preflightSeq) return false
    if (inst.preflight.state === 'ok') return false
    const error = String(err?.message || err).slice(0, 300)
    if (inst.preflight.state === 'failed' && inst.preflight.error === error) return false
    const wasPending = inst.preflight.state === 'pending'
    inst.preflightSeq += 1
    inst.preflight = { state: 'failed', at: now(), error }
    if (wasPending) {
      log.warn?.(`[acp] ${base.id}: new install failed to start (preflight); calls fail with this reason, the replaced install is not used`, { error })
    }
    notifyFollow()
    return true
  }

  function preflight(inst) {
    if (inst.preflightPromise) return inst.preflightPromise
    const seq = ++inst.preflightSeq
    inst.preflight = { state: 'pending', at: now(), error: '' }
    const task = counted(inst, '', a => a.start()).then(
      info => {
        if (seq === inst.preflightSeq) confirmPreflight(inst, 'preflight', info)
        return inst.preflight
      },
      err => {
        if (failPreflight(inst, err, seq)) return inst.preflight
        if (inst === current && inst.preflight?.state === 'ok') return inst.preflight
        return { state: 'failed', at: now(), error: String(err?.message || err).slice(0, 300) }
      },
    ).finally(() => {
      if (inst.preflightPromise === task) inst.preflightPromise = null
    })
    inst.preflightPromise = task
    return task
  }

  /** #242 Check local install (rotating if changed) and explicitly preflight the current install. Never falls back. */
  async function verifyCurrentInstall() {
    if (disposed) {
      const pf = { state: 'failed', at: now(), error: `${base.id}: adapter disposed` }
      return { rotated: false, ok: false, version: '', error: pf.error, preflight: pf }
    }
    const rotated = checkInstall()
    const inst = current
    if (!follow) {
      try {
        const info = await counted(inst, '', a => a.start())
        capture(inst)
        return { rotated: false, ok: true, version: versionOf(inst) || String(info?.version || ''), error: '', preflight: { state: 'ok', at: now(), error: '' } }
      } catch (err) {
        const error = String(err?.message || err).slice(0, 300)
        return { rotated: false, ok: false, version: versionOf(inst), error, preflight: { state: 'failed', at: now(), error } }
      }
    }
    const pf = await (inst.preflightPromise || preflight(inst))
    capture(inst)
    return {
      rotated,
      ok: pf?.state === 'ok',
      version: versionOf(inst),
      error: pf?.state === 'ok' ? '' : String(pf?.error || '新版本启动失败'),
      preflight: pf ? { ...pf } : null,
    }
  }

  /** #242 Live activity across current + draining instances (idle sessions do NOT count as busy). */
  function busySummary() {
    const currentCalls = current.calls + (current.calls === 0 && !current.adapter.quiescent() ? 1 : 0)
    const currentStops = current.adapter.stopCount()
    let drainingCalls = 0
    let drainingStops = 0
    for (const inst of retiring) {
      drainingCalls += inst.calls + (inst.calls === 0 && !inst.adapter.quiescent() ? 1 : 0)
      drainingStops += inst.adapter.stopCount()
    }
    const totalCalls = currentCalls + drainingCalls
    const totalStops = currentStops + drainingStops
    return {
      busy: totalCalls > 0 || totalStops > 0,
      calls: currentCalls,
      stops: currentStops,
      drainingCalls,
      drainingStops,
      totalCalls,
      totalStops,
    }
  }

  /** Compare the installation the host resolves to now with the current instance's; rotate when it differs. */
  function checkInstall() {
    if (disposed || !follow) return false
    for (const inst of retiring) sweep(inst)
    let next
    try { next = resolveLaunch() } catch (err) {
      log.warn?.(`[acp] ${base.id}: could not resolve the local install`, { error: String(err?.message || err) })
      return false
    }
    const cur = current.launch
    if (next.identity === cur.identity) { missingSince = 0; capture(current); return false }
    // Something that was there is gone: the command itself, the local CLI behind a pin, or the companion CLI.
    const lost = !next.identity || (cur.source === 'local' && next.source !== 'local') || (Boolean(cur.companion) && !next.companion)
    if (lost) {
      missingSince ||= now()
      if (now() - missingSince < installMissingGraceMs) return false
    }
    missingSince = 0
    rotate(next, lost ? 'local install removed' : cur.identity ? 'local install changed' : 'local install appeared')
    return true
  }

  function counted(inst, sid, fn) {
    inst.started = true
    inst.calls += 1
    let promise
    try { promise = Promise.resolve(fn(inst.adapter)) } catch (err) { promise = Promise.reject(err) }
    if (sid) {
      if (!inst.running.has(sid)) inst.running.set(sid, new Set())
      inst.running.get(sid).add(promise)
    }
    const done = () => {
      inst.calls -= 1
      if (sid) {
        const set = inst.running.get(sid)
        set?.delete(promise)
        if (set && !set.size) inst.running.delete(sid)
      }
      if (inst !== current) sweep(inst)
    }
    promise.then(done, done)
    return promise
  }

  // A cancel (or discard) reaches work that has not been handed to an instance yet: it waits below for a superseded
  // instance to finish with the session, and must then not start (same rule as the adapter's cancellationGuard).
  const waiters = new Map() // kernel session id -> Set<{ cancelled }> of calls waiting for a handover
  const invalidate = sid => { for (const w of waiters.get(sid) || []) w.cancelled = true }

  // What still ties a kernel session to a superseded instance, as a promise to wait for; null when new work for it
  // can start on the current installation now. Whatever the old instance runs or owes for the session ends there,
  // never on the new installation's behalf.
  function handover(sid) {
    if (disposed) throw new Error(`${base.id}: adapter disposed`)
    checkInstall()
    const owner = owners.get(sid)
    if (!owner || owner === current) return null
    return (async () => {
      if (await owner.adapter.waitForCancellation(sid) === 'abandoned') throw new Error('上一回合尚未确认停止')
      const running = owner.running.get(sid)
      if (running?.size) { await Promise.allSettled([...running]); return }
      sweep(owner)
      // Nothing in flight and still not handed over: that instance no longer knows the session.
      if (owners.get(sid) === owner) owners.delete(sid)
    })()
  }

  // New work on a session: on the current installation, retried there when the instance was superseded between
  // routing and its own process start. With nothing to wait for, the instance is called in the caller's own tick, so
  // a cancel issued right after the call finds the operation (the adapter registers its guard synchronously).
  function work(sessionId, fn, whenCancelled, { kind = 'call', succeeded = (_res, inst) => instStarted(inst) } = {}) {
    const sid = String(sessionId)
    const attempt = n => {
      let waiting
      try { waiting = handover(sid) } catch (err) { return Promise.reject(err) }
      if (waiting) {
        const waiter = { cancelled: false }
        if (!waiters.has(sid)) waiters.set(sid, new Set())
        waiters.get(sid).add(waiter)
        const leave = () => {
          const set = waiters.get(sid)
          set?.delete(waiter)
          if (set && !set.size) waiters.delete(sid)
        }
        return waiting.then(
          () => { leave(); return waiter.cancelled && whenCancelled ? whenCancelled() : attempt(n) },
          err => { leave(); throw err },
        )
      }
      const inst = current
      if (!owners.has(sid)) owners.set(sid, inst)
      return counted(inst, sid, fn).then(
        res => {
          if (succeeded(res, inst)) confirmPreflight(inst, kind)
          return res
        },
        err => {
          if (!err?.superseded) {
            if (instStarted(inst)) confirmPreflight(inst, kind)
            else if (inst.adapter.health?.()?.stage === 'initialize') failPreflight(inst, err)
          }
          if (!err?.superseded || n >= 2) throw err
          return attempt(n + 1)
        },
      )
    }
    return attempt(0)
  }

  const ownerOf = sessionId => owners.get(String(sessionId)) || current
  const instances = () => [current, ...retiring]

  function forget(sid, inst) {
    if (owners.get(sid) === inst && !inst.adapter.hasSession(sid) && !inst.adapter.pendingCancellation(sid)) owners.delete(sid)
  }

  function status() {
    const cur = current.launch
    return {
      enabled: follow,
      via: cur.via,
      source: cur.source,
      identity: short(current.identity),
      command: cur.command,
      version: String(cur.version || ''),
      label: labelOf(current),
      companion: cur.companion ? { env: cur.companion.env, path: cur.companion.path, version: String(cur.companion.version || ''), explicit: cur.companion.explicit } : null,
      runningVersion: current.adapter.agentInfo ? String(current.adapter.agentInfo.version || '') : '',
      pid: current.adapter.pid || null,
      preflight: current.preflight ? { ...current.preflight } : null,
      switches,
      lastSwitch: lastSwitch ? { at: lastSwitch.at, reason: lastSwitch.reason, from: lastSwitch.from, to: labelOf(lastSwitch.to) } : null,
      missingSince,
      // Superseded instances that still exist, with what keeps them: in-flight calls, sessions, unreleased stops.
      draining: [...retiring].map(inst => ({
        version: labelOf(inst), identity: short(inst.identity), pid: inst.adapter.pid || null, since: inst.supersededAt,
        calls: inst.calls, sessions: inst.adapter.sessionCount(), stops: inst.adapter.stopCount(),
      })),
    }
  }

  const adapter = {
    get id() { return current.adapter.id },
    get manifest() { return current.adapter.manifest },
    get permission() { return current.adapter.permission },
    get mode() { return current.adapter.mode },
    get agentInfo() { return current.adapter.agentInfo },
    get agentCapabilities() { return current.adapter.agentCapabilities },
    get models() { return current.adapter.models },
    get catalogSeq() { return seqBase + (Number(current.adapter.catalogSeq) || 0) },
    get isolation() { return current.adapter.isolation },
    get pid() { return current.adapter.pid },
    get gateway() { return current.adapter.gateway },
    get usageScope() { return current.adapter.usageScope },
    health: () => current.adapter.health(),
    onUpdate(fn) { updateListeners.add(fn); return () => updateListeners.delete(fn) },
    onStopChange(fn) { stopListeners.add(fn); return () => stopListeners.delete(fn) },
    start() {
      checkInstall()
      const inst = current
      return counted(inst, '', a => a.start()).then(
        info => { confirmPreflight(inst, 'start', info); return info },
        err => { failPreflight(inst, err); throw err },
      )
    },
    detect() {
      checkInstall()
      const inst = current
      return counted(inst, '', a => a.detect()).then(res => {
        if (res?.installed) confirmPreflight(inst, 'detect', { version: res.version })
        return res
      })
    },
    createSession(params = {}) {
      const sid = String(params.sessionId)
      return work(sid, a => a.createSession(params), null, { kind: 'createSession', succeeded: () => true })
        .catch(err => { forget(sid, ownerOf(sid)); throw err })
    },
    setModel: (sessionId, arg) => work(sessionId, a => a.setModel(sessionId, arg), () => ({ ok: false, rejected: true, reason: 'ACP model selection cancelled' }), { kind: 'setModel', succeeded: (res, inst) => res?.ok === true || instStarted(inst) }),
    compact: (sessionId, arg) => work(sessionId, a => a.compact(sessionId, arg), () => ({ command: '', stopReason: 'cancelled', usage: null }), { kind: 'compact', succeeded: (res, inst) => (Boolean(res?.stopReason) && res.stopReason !== 'cancelled') || instStarted(inst) }),
    prompt: (sessionId, text) => work(sessionId, a => a.prompt(sessionId, text), () => ({ stopReason: 'cancelled', usage: null }), { kind: 'prompt', succeeded: (res, inst) => (Boolean(res?.stopReason) && res.stopReason !== 'cancelled') || instStarted(inst) }),
    // Asked right before a run decides whether the session still has its live context: a session whose installation
    // was just replaced has none (it is restored on the new one), unless its turn is still running on the old one.
    hasSession(sessionId) { checkInstall(); return ownerOf(sessionId).adapter.hasSession(sessionId) },
    getSessionLastActivity: sessionId => ownerOf(sessionId).adapter.getSessionLastActivity(sessionId),
    getSessionProcessInfo: sessionId => ownerOf(sessionId).adapter.getSessionProcessInfo?.(sessionId) ?? null,
    getSessionModel: sessionId => ownerOf(sessionId).adapter.getSessionModel(sessionId),
    getSessionUsageContext: sessionId => ownerOf(sessionId).adapter.getSessionUsageContext(sessionId),
    checkKernelMcp: () => current.adapter.checkKernelMcp(),
    recordFailure: (err, stage) => current.adapter.recordFailure(err, stage),
    async discardSession(sessionId, arg) {
      const sid = String(sessionId)
      const inst = ownerOf(sid)
      invalidate(sid)
      try { return await counted(inst, '', a => a.discardSession(sessionId, arg)) } finally { forget(sid, inst) }
    },
    canPark: sessionId => ownerOf(sessionId).adapter.canPark(sessionId),
    isParked: sessionId => ownerOf(sessionId).adapter.isParked(sessionId),
    // #417 Counted as a call on the session: a handover, and a sweep of a superseded instance, wait until it is closed.
    parkSession(sessionId, { idleMs, busy = () => false } = {}) {
      const sid = String(sessionId)
      const inst = ownerOf(sid)
      let self = null
      const calls = () => waiters.has(sid) || [...inst.running.get(sid) || []].some(call => call !== self)
      self = counted(inst, sid, a => a.parkSession(sid, { idleMs, busy: () => calls() || busy() }))
      return self
    },
    // A turn is cancelled where it runs, also on a superseded instance.
    cancel(sessionId, arg) {
      const inst = ownerOf(sessionId)
      invalidate(String(sessionId))
      return counted(inst, '', a => a.cancel(sessionId, arg))
    },
    waitForCancellation: sessionId => ownerOf(sessionId).adapter.waitForCancellation(sessionId),
    pendingCancellation: sessionId => ownerOf(sessionId).adapter.pendingCancellation(sessionId),
    heldStops: sessionId => ownerOf(sessionId).adapter.heldStops(sessionId),
    acknowledgeStop(sessionId, arg) {
      const inst = ownerOf(sessionId)
      const result = inst.adapter.acknowledgeStop(sessionId, arg)
      if (inst !== current) sweep(inst)
      return result
    },
    holdRestoredStop(params) {
      const sid = String(params?.sessionId || '')
      if (sid && !owners.has(sid)) owners.set(sid, current)
      return ownerOf(sid).adapter.holdRestoredStop(params)
    },
    unconfirmedGatewayStops: () => instances().flatMap(inst => inst.adapter.unconfirmedGatewayStops()),
    inflightGatewayPrompts: () => instances().flatMap(inst => inst.adapter.inflightGatewayPrompts()),
    async cancelActivePrompts() { await Promise.allSettled(instances().map(inst => inst.adapter.cancelActivePrompts())) },
    autoModeClassifierMetrics: () => sumAutoModeClassifierMetrics([retiredAutoModeMetrics, ...instances().map(inst => inst.adapter.autoModeClassifierMetrics?.())]),
    /** #229 Compare the local installation now; true when the adapter moved to a new one. */
    checkInstall,
    /** #242 Check local installation and run explicit preflight verification on the active install. */
    verifyCurrentInstall,
    /** #242 In-flight calls, unconfirmed stops, and draining work (idle sessions excluded). */
    busySummary,
    /** #229 What is followed and what is still draining (get-state.harnesses[].status.follow). */
    followStatus: status,
    onFollow(fn) { followListeners.add(fn); return () => followListeners.delete(fn) },
    async dispose() {
      disposed = true
      const list = instances()
      retiring.clear()
      owners.clear()
      await Promise.allSettled(list.map(inst => inst.adapter.dispose()))
    },
  }
  const subscribe = fn => {
    catalogListeners.add(fn)
    if (lastCatalog) fn(lastCatalog)
    return () => catalogListeners.delete(fn)
  }
  if (current.adapter.onHermesCatalog) {
    adapter.onHermesCatalog = subscribe
    // #137 name kept for callers of the Hermes adapter.
    adapter.checkHermesInstall = checkInstall
  } else adapter.onCatalog = subscribe
  if (typeof current.adapter.syncCatalog === 'function') {
    Object.defineProperties(adapter, {
      authFingerprint: { get: () => current.adapter.authFingerprint, enumerable: true },
      catalogStale: { get: () => current.adapter.catalogStale, enumerable: true },
    })
    adapter.syncCatalog = catalog => current.adapter.syncCatalog(catalog)
    adapter.setCatalogReprobe = fn => {
      catalogReprobe = typeof fn === 'function' ? fn : null
      current.adapter.setCatalogReprobe(fn)
    }
  }
  return adapter
}
