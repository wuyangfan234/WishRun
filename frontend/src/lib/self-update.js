// #377 The in-app update as the page sees it. The kernel keeps the state (src/core/self-update.mjs) and goes away in the
// middle of it, so the page keeps the last answer, says that nobody answers, and takes over whatever the kernel says
// once it is back. Nothing is concluded here.
import { useCallback, useEffect, useRef, useState } from 'react'
import { rpc } from './api.js'
import { t } from './i18n/index.js'

export const UPDATE_STEPS = Object.freeze(['downloading', 'verifying', 'installing', 'switching', 'restarting', 'verifying_health'])
const FINAL = { succeeded: 'done', failed: 'failed', rolled_back: 'failed', idle: 'none', available: 'offer' }
const RESTARTING = new Set(['switching', 'restarting', 'verifying_health', 'rolling_back'])
/** The watchdog needs at most two restarts and two observations of two minutes each. */
const STUCK_MS = 5 * 60_000
const POLL_MS = 1000
const ASK_POLL_MS = 3000

/** Whether the bundle that runs here was loaded before the update finished. */
const pageIsOlder = (status, loadedAt) => status.phase === 'succeeded' && loadedAt < status.finishedAt

/**
 * What to show: kind 'none' | 'offer' | 'manual' | 'active' | 'done' | 'failed'. `step` is the number of steps that are
 * through, `fraction` the part of the current one, or null when it is not known.
 */
export function selfUpdateView({ status, offlineSince = 0 }, { now = Date.now(), loadedAt = performance.timeOrigin } = {}) {
  if (!status) return { kind: 'none' }
  let kind = FINAL[status.phase] ?? 'active'
  if (kind === 'offer' && !status.support?.ok) kind = 'manual'
  if (kind === 'done') return { kind, reload: pageIsOlder(status, loadedAt) }
  if (kind !== 'active') return { kind }
  const offline = offlineSince > 0
  const phase = offline && RESTARTING.has(status.phase) ? 'restarting' : status.phase
  const { received, total } = status.download ?? {}
  return {
    kind, phase, offline, stuck: offline && now - offlineSince > STUCK_MS,
    // Waiting comes between the build and the switch. A rollback goes back over the last steps, so it has no place here.
    step: UPDATE_STEPS.indexOf(phase === 'waiting_idle' ? 'switching' : phase),
    fraction: phase === 'downloading' && total > 0 ? Math.min(1, received / total) : null,
  }
}

export function phaseText(phase, status) {
  if (phase === 'downloading') return t('selfUpdate.phase.downloading', { version: status.to?.version ?? '' })
  if (phase === 'installing') return t(status.step === 'build' ? 'selfUpdate.phase.building' : 'selfUpdate.phase.installing')
  return t(`selfUpdate.phase.${phase}`)
}

/** The one line in the sidebar, or null. `release` is the state of the version check (#108). */
export function sidebarUpdate(self, release) {
  const view = selfUpdateView(self)
  if (view.kind === 'active') {
    const percent = view.fraction === null ? '' : ` ${Math.floor(view.fraction * 100)}%`
    return { tone: 'busy', action: 'open', label: phaseText(view.phase, self.status) + percent }
  }
  if (view.kind === 'failed') return { tone: 'failed', action: 'open', label: t(self.status.phase === 'rolled_back' ? 'selfUpdate.badgeRolledBack' : 'selfUpdate.badgeFailed') }
  if (view.kind === 'done') return view.reload ? { tone: 'done', action: 'reload', label: t('selfUpdate.badgeReload') } : null
  if (release?.updateAvailable !== true) return null
  if (view.kind === 'offer') return { tone: 'offer', action: 'start', label: t('selfUpdate.badgeStart', { version: self.status.to.version }) }
  return { tone: 'offer', action: 'link', label: t('updates.badge', { version: release.latestVersion }), href: release.releaseUrl }
}

/** `release`: the state of the version check. A change there can change what is offered. */
export function useSelfUpdate(release) {
  const [state, setState] = useState({ status: null, offlineSince: 0 })
  const [pending, setPending] = useState('')
  const [error, setError] = useState(null)
  const latest = useRef(0) // an answer is only good if nothing was asked after it

  const load = useCallback(async () => {
    const seq = ++latest.current
    try {
      const status = await rpc('get-self-update', {}, { signal: AbortSignal.timeout(5000) })
      if (seq === latest.current) setState({ status, offlineSince: 0 })
    } catch {
      if (seq === latest.current) setState(prev => ({ ...prev, offlineSince: prev.offlineSince || Date.now() }))
    }
  }, [])

  const act = useCallback(async (action, input) => {
    setPending(action)
    setError(null)
    latest.current += 1
    try {
      const status = await rpc('self-update-action', { action, ...input })
      latest.current += 1
      setState({ status, offlineSince: 0 })
      return true
    } catch (err) {
      setError({ action, code: err.code, message: String(err?.message || err) })
      await load()
      return false
    } finally {
      setPending('')
    }
  }, [load])

  const { status } = state
  const busy = status ? status.inFlight.cards + status.inFlight.topics : 0
  // Asked by the kernel, not by this page: tasks may have started a moment ago.
  const asking = error?.code === 'SELF_UPDATE_BUSY' && busy > 0 && status.phase !== 'idle'
  const { kind } = selfUpdateView(state)

  useEffect(() => {
    const read = () => { if (document.visibilityState === 'visible') load() }
    window.addEventListener('focus', read)
    document.addEventListener('visibilitychange', read)
    return () => {
      window.removeEventListener('focus', read)
      document.removeEventListener('visibilitychange', read)
    }
  }, [load])
  useEffect(() => { load() }, [load, release?.enabled, release?.updateAvailable, release?.latestVersion])
  useEffect(() => {
    if (kind !== 'active' && !asking) return
    const timer = setTimeout(load, kind === 'active' ? POLL_MS : ASK_POLL_MS)
    return () => clearTimeout(timer)
  }, [state, kind, asking, load])

  // What a click installs. After a failure that is the latest version now, which may be newer than the one that failed.
  const target = (kind === 'offer' ? null : release?.latestVersion) ?? status?.to?.version ?? ''
  const start = useCallback((whenBusy = 'ask') => act('start', { version: target, whenBusy }), [act, target])
  const clearError = useCallback(() => setError(null), [])
  return { ...state, pending, error, asking, target, load, act, start, clearError }
}
