import { decisionTitle, kernelText } from './i18n/kernel.js'
import { t as translate } from './i18n/index.js'
import { getTopicErrorState, summarizeTopicError, topicCode, topicErrorDetail } from './topic-locator.js'
// #67 Notification engine: Web Audio chime (zero audio files) + browser desktop notification + snapshot diff
// of the events the user cares about (card done / failed / gate handed to a human / chief reply finished /
// topic waiting on you). Plain ES module without JSX so `node --test` imports it directly.
//
// Mirrors the legacy plugin src/client/notifications.js (same three tones, same `silent: true` desktop notification
// with an 8 s auto-close, same "max 3 per diff"), adapted to this repo's snapshot:
//   - todos carry no `revision` column, so dedup keys use `updatedAt` (bumped by every db.updateTodo) plus a
//     per-id high-water mark, so a stale snapshot can never replay a transition (see evidence/k67/README.md);
//   - there is no `gateKind`; it is derived from phase + hasPlan / hasQuestion / deliverable (todoGateKind).
// Every browser API degrades silently: no AudioContext, autoplay not yet unlocked, Notification missing,
// permission denied or `isSecureContext === false` (LAN plain HTTP) all return false / a status string and
// never throw or log to the console.

export const MAX_EVENTS_PER_DIFF = 3
export const DESKTOP_NOTIFICATION_TIMEOUT_MS = 8000
const SEEN_LIMIT = 240

const win = () => (typeof window !== 'undefined' ? window : null)

// ---------------------------------------------------------------- Web Audio chime

/** Note tables. `start` / `dur` are seconds from the chime start; gain is the envelope peak. */
export const CHIME_PRESETS = Object.freeze({
  // Warm ascending major triad C5 → E5 → G5: something finished.
  success: Object.freeze({
    type: 'sine',
    notes: Object.freeze([
      Object.freeze({ note: 'C5', freq: 523.25, start: 0, dur: 0.16, gain: 0.09 }),
      Object.freeze({ note: 'E5', freq: 659.25, start: 0.08, dur: 0.18, gain: 0.09 }),
      Object.freeze({ note: 'G5', freq: 783.99, start: 0.16, dur: 0.3, gain: 0.08 }),
    ]),
  }),
  // Two-note chime D5 → A5: waiting on you (plan / question / merge / deliverable / topic decision).
  attention: Object.freeze({
    type: 'sine',
    notes: Object.freeze([
      Object.freeze({ note: 'D5', freq: 587.33, start: 0, dur: 0.18, gain: 0.085 }),
      Object.freeze({ note: 'A5', freq: 880, start: 0.11, dur: 0.28, gain: 0.085 }),
    ]),
  }),
  // Low falling pair G4 → Eb4 on a triangle wave: a run failed.
  error: Object.freeze({
    type: 'triangle',
    notes: Object.freeze([
      Object.freeze({ note: 'G4', freq: 392, start: 0, dur: 0.16, gain: 0.09 }),
      Object.freeze({ note: 'Eb4', freq: 311.13, start: 0.14, dur: 0.26, gain: 0.09 }),
    ]),
  }),
})

const ATTACK_S = 0.02
const FLOOR_GAIN = 0.0001

/**
 * Schedule one chime on any BaseAudioContext (the live AudioContext or an OfflineAudioContext for evidence).
 * Returns the notes actually scheduled: [{ note, freq, type, start, peakAt, end, stop, gain }] (absolute times).
 */
export function scheduleChime(ctx, tone = 'success', startAt) {
  const preset = CHIME_PRESETS[tone] || CHIME_PRESETS.success
  const t0 = Number.isFinite(startAt) ? startAt : ctx.currentTime
  const scheduled = []
  for (const n of preset.notes) {
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    const start = t0 + n.start
    const end = start + n.dur
    osc.type = preset.type
    osc.frequency.setValueAtTime(n.freq, start)
    gain.gain.setValueAtTime(FLOOR_GAIN, start)
    gain.gain.exponentialRampToValueAtTime(n.gain, start + ATTACK_S)
    gain.gain.exponentialRampToValueAtTime(FLOOR_GAIN, end)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start(start)
    osc.stop(end + 0.02)
    scheduled.push({ note: n.note, freq: n.freq, type: preset.type, start, peakAt: start + ATTACK_S, end, stop: end + 0.02, gain: n.gain })
  }
  return scheduled
}

let sharedAudioCtx = null
const audioListeners = new Set()

function emitAudioStatus() {
  const status = getAudioStatus()
  for (const fn of audioListeners) {
    try { fn(status) } catch {}
  }
}

/**
 * The page's single AudioContext. Only created when `create` is set (from a user gesture): creating or
 * resuming one before any gesture is refused by the autoplay policy and would log a browser warning.
 */
export function getAudioContext({ create = false } = {}) {
  if (sharedAudioCtx) return sharedAudioCtx
  if (!create) return null
  const w = win()
  const Ctor = w && (w.AudioContext || w.webkitAudioContext)
  if (!Ctor) return null
  try {
    sharedAudioCtx = new Ctor()
    sharedAudioCtx.onstatechange = () => emitAudioStatus()
  } catch {
    sharedAudioCtx = null
  }
  return sharedAudioCtx
}

/** 'unsupported' (no Web Audio) | 'locked' (waiting for a click / key press) | 'ready'. */
export function getAudioStatus() {
  const w = win()
  if (!w || !(w.AudioContext || w.webkitAudioContext)) return 'unsupported'
  if (!sharedAudioCtx) return 'locked'
  return sharedAudioCtx.state === 'running' ? 'ready' : 'locked'
}

export function subscribeAudioStatus(fn) {
  audioListeners.add(fn)
  return () => audioListeners.delete(fn)
}

/** Call from a user gesture: creates / resumes the context. Never throws. */
export function unlockAudio() {
  const ctx = getAudioContext({ create: true })
  if (!ctx) return getAudioStatus()
  if (ctx.state === 'suspended') {
    try {
      const p = ctx.resume()
      if (p && typeof p.then === 'function') p.then(emitAudioStatus, () => {})
    } catch {}
  }
  emitAudioStatus()
  return getAudioStatus()
}

/** Unlock on the first pointer / key gesture anywhere on the page; listeners drop once audio is running. */
export function installAudioUnlock(target) {
  const el = target || (typeof document !== 'undefined' ? document : null)
  if (!el || typeof el.addEventListener !== 'function') return () => {}
  const events = ['pointerdown', 'keydown', 'touchstart']
  const onGesture = () => {
    unlockAudio()
    if (getAudioStatus() !== 'locked') remove()
  }
  const remove = () => {
    for (const ev of events) el.removeEventListener(ev, onGesture, true)
  }
  for (const ev of events) el.addEventListener(ev, onGesture, true)
  return remove
}

/** Play a tone if audio is unlocked; otherwise (or on any failure) do nothing and return false. */
export function playNotificationChime(tone = 'success') {
  const ctx = getAudioContext()
  if (!ctx || ctx.state !== 'running') return false
  try {
    scheduleChime(ctx, tone)
    return true
  } catch {
    return false
  }
}

/** Test hook: forget the shared context (node --test swaps `window` between cases). */
export function resetAudioForTests() {
  sharedAudioCtx = null
  audioListeners.clear()
}

// ---------------------------------------------------------------- desktop notifications

/** 'unsupported' | 'insecure' (plain-HTTP LAN page) | 'default' | 'granted' | 'denied'. */
export function getBrowserNotificationPermission() {
  const w = win()
  if (!w || typeof w.Notification === 'undefined') return 'unsupported'
  if (w.isSecureContext === false) return 'insecure'
  const p = w.Notification.permission
  return p === 'granted' || p === 'denied' ? p : 'default'
}

export async function requestBrowserNotificationPermission() {
  const current = getBrowserNotificationPermission()
  if (current !== 'default') return current
  const w = win()
  try {
    const res = await w.Notification.requestPermission()
    return res === 'granted' || res === 'denied' ? res : getBrowserNotificationPermission()
  } catch {
    return 'denied'
  }
}

export function permissionLabel(permission) {
  switch (permission) {
    case 'granted': return translate('notifications.allowed')
    case 'denied': return translate('notifications.blockedByBrowser')
    case 'insecure': return translate('notifications.requiresHttps')
    case 'unsupported': return translate('notifications.unsupportedBrowser')
    default: return translate('notifications.permissionNeeded')
  }
}

/** One line under the desktop switch saying what the browser will actually do. */
export function desktopPermissionHint(permission) {
  switch (permission) {
    case 'granted': return translate('notifications.silentDesktopAlertsDisappearAfter8')
    case 'denied': return translate('notifications.notificationsAreBlockedAllowThemIn')
    case 'insecure': return translate('notifications.desktopNotificationsRequireASecureContext')
    case 'unsupported': return translate('notifications.thisBrowserDoesNotSupportDesktop')
    default: return translate('notifications.requestPermissionAndChooseAllowIn')
  }
}

export function audioStatusLabel(status) {
  if (status === 'ready') return translate('notifications.soundReady')
  if (status === 'unsupported') return translate('notifications.webAudioUnavailable')
  return translate('notifications.clickThePageToEnableSound')
}

export function showBrowserNotification({ title, body = '', tag = '', onClick, timeoutMs = DESKTOP_NOTIFICATION_TIMEOUT_MS } = {}) {
  if (getBrowserNotificationPermission() !== 'granted') return false
  const w = win()
  try {
    const n = new w.Notification(title || 'WishRun', {
      body: String(body || ''),
      tag: tag || undefined,
      silent: true, // the chime is ours; the OS sound would double it
    })
    n.onclick = () => {
      try { w.focus() } catch {}
      try { onClick?.() } catch {}
      try { n.close() } catch {}
    }
    setTimeout(() => { try { n.close() } catch {} }, timeoutMs)
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- snapshot diff

const GATE_LABELS = Object.freeze({
  get plan() { return translate('notifications.planReadyForApproval') },
  get question() { return translate('notifications.decisionNeededToContinue') },
  get merge() { return translate('notifications.reviewPassedReadyForMergeAnd') },
  get mergeUnreviewed() { return translate('notifications.readyForMergeAndAcceptance') },
  get deliverable() { return translate('notifications.deliveryReadyForAcceptance') },
  get review() { return translate('notifications.actionNeeded') },
})

/**
 * Which human gate a card stub sits at: 'plan' | 'question' (phase confirm), 'deliverable' | 'merge' |
 * 'review' (phase review), '' otherwise. Derived because this snapshot has no gateKind field.
 */
export function todoGateKind(td) {
  if (!td) return ''
  if (td.phase === 'confirm') {
    if (td.hasQuestion) return 'question'
    if (td.hasPlan) return 'plan'
    return ''
  }
  if (td.phase === 'review') {
    if (td.deliverable?.delivered) return 'deliverable'
    if (td.branchName || td.reviewSha) return 'merge'
    return 'review'
  }
  return ''
}

export function gateLabel(td, kind = todoGateKind(td)) {
  if (kind === 'merge') return td?.review?.verdict === 'APPROVED' ? GATE_LABELS.merge : GATE_LABELS.mergeUnreviewed
  return GATE_LABELS[kind] || GATE_LABELS.review
}

const ts = x => Number(x?.updatedAt || 0)
// A highlight (`==text==`) keeps its text; a comparison such as `rc==0` is left alone.
const plain = (text, max) => String(text || '').replace(/(^|[^\w=])==(?=\S)([^=\n]*?[^\s=])==(?![\w=])/g, '$1$2').replace(/[#*`>_~\[\]]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)

function lastAssistant(topic) {
  const list = Array.isArray(topic?.messages) ? topic.messages : []
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role === 'assistant') return list[i]
  }
  return null
}

const openWaiting = tp => (tp?.waiting && !tp.waiting.answeredAt ? tp.waiting : null)

// Lower runs first when more than MAX_EVENTS_PER_DIFF compete: failures, then "waiting on you", then done.
const TONE_RANK = { error: 0, attention: 1, success: 2 }

/** Every event between two snapshots, highest priority first (no cap). */
export function collectCompletionEvents(prevState, nextState) {
  if (!prevState || !nextState) return []
  const events = []

  const prevTodos = new Map((prevState.todos || []).map(td => [td.id, td]))
  for (const td of nextState.todos || []) {
    const old = prevTodos.get(td?.id)
    if (!old || ts(td) < ts(old)) continue // new card, or a stale snapshot of a card we have seen newer
    const label = translate('notifications.task', { number: td.number })
    if (old.phase !== 'done' && td.phase === 'done') {
      events.push({ id: `done:${td.id}:${ts(td)}`, kind: 'done', tone: 'success', title: translate('notifications.completed', { label }), body: td.title || '', todoId: td.id, projectId: td.projectId })
      continue
    }
    if (old.phase !== 'failed' && td.phase === 'failed') {
      const err = plain(kernelText(td.lastError), 80)
      events.push({ id: `failed:${td.id}:${ts(td)}`, kind: 'failed', tone: 'error', title: translate('notifications.failed', { label }), body: err ? `${td.title || ''} — ${err}` : (td.title || ''), todoId: td.id, projectId: td.projectId })
      continue
    }
    const gate = todoGateKind(td)
    if (gate && gate !== todoGateKind(old)) {
      events.push({ id: `gate:${td.id}:${gate}:${ts(td)}`, kind: 'gate', gate, tone: 'attention', title: `${label} ${gateLabel(td, gate)}`, body: td.title || '', todoId: td.id, projectId: td.projectId })
    }
  }

  const prevTopics = new Map((prevState.topics || []).map(tp => [tp.id, tp]))
  for (const tp of nextState.topics || []) {
    const old = prevTopics.get(tp?.id)
    if (!old || ts(tp) < ts(old)) continue
    if (tp.archived) continue // #59: an archived topic never notifies (it is never woken either)
    const name = tp.title || translate('common.topic')
    const wait = openWaiting(tp)
    const oldWait = openWaiting(old)
    if (wait && (!oldWait || Number(oldWait.askedAt || 0) !== Number(wait.askedAt || 0))) {
      events.push({ id: `topic-wait:${tp.id}:${Number(wait.askedAt || 0) || ts(tp)}`, kind: 'topic-wait', tone: 'attention', title: translate('notifications.leadNeedsYourDecision', { name }), body: plain(decisionTitle(wait.title) || wait.why, 120), topicId: tp.id, cardId: wait.cardId || '' })
    }
    const reply = lastAssistant(tp)
    const oldReply = lastAssistant(old)
    if (!tp.running && reply && reply.id !== oldReply?.id) {
      const title = reply.meta?.role === 'executor'
        ? translate('notifications.executorReplied', { agent: reply.meta.agentName, name })
        : translate('notifications.leadReplied', { name })
      events.push({ id: `chief-done:${tp.id}:${reply.id}`, kind: 'chief-done', tone: 'success', title, body: plain(reply.content, 100) || translate('notifications.openToReadTheLatestReply'), topicId: tp.id })
    }
    // A new topic fault (a new or changed lastError, or a newly trailing failed system message on kernels without
    // lastError): an error toast / desktop notification named 「T-xx title」 that opens the topic. One per fault (key).
    // A slim old row (messagesWindow 'none': the 「show archived」 page and out-of-page references) has no messages, so
    // without lastError its fault state is unknown: skip the comparison, or a fault already on record would read as new
    // once the row turns into a page row (an archived failed topic is restored, a referenced topic enters the page).
    const oldUnknown = old.messagesWindow === 'none' && !old.lastError
    const err = getTopicErrorState(tp)
    const oldErr = getTopicErrorState(old)
    if (err && !oldUnknown && err.key !== oldErr?.key) {
      const code = topicCode(tp)
      events.push({
        id: `topic-error:${tp.id}:${err.key}`,
        kind: 'topic-error',
        tone: 'error',
        title: translate('topicLocator.notifyTopicFailed', { label: code ? `${code} ${name}` : name }),
        // Error codes carry underscores, so the detail skips plain() (which would treat them as markdown).
        body: summarizeTopicError(topicErrorDetail(err), 120) || translate('topicLocator.notifyOpenToInspect'),
        topicId: tp.id,
      })
    }
  }

  return events
    .map((ev, i) => ({ ev, i }))
    .sort((a, b) => (TONE_RANK[a.ev.tone] - TONE_RANK[b.ev.tone]) || (a.i - b.i))
    .map(x => x.ev)
}

/** At most `limit` (3) events per diff. */
export function detectCompletionEvents(prevState, nextState, { limit = MAX_EVENTS_PER_DIFF } = {}) {
  return collectCompletionEvents(prevState, nextState).slice(0, Math.max(0, limit))
}

/**
 * Per-id high-water view: for every todo / topic in `snap`, keep whichever of (seen, snap) has the larger
 * updatedAt. Diffing against this view means an out-of-order (older) snapshot never looks like a transition.
 * Ids absent from `snap` (deleted / archived) drop out.
 */
export function advanceNotifyView(view, snap) {
  if (!snap) return view
  const pick = (seenList, nextList) => {
    const seen = new Map((seenList || []).map(x => [x.id, x]))
    return (nextList || []).map(x => {
      const old = seen.get(x?.id)
      return old && ts(old) > ts(x) ? old : x
    })
  }
  if (!view) return { todos: [...(snap.todos || [])], topics: [...(snap.topics || [])] }
  return { todos: pick(view.todos, snap.todos), topics: pick(view.topics, snap.topics) }
}

const TOAST_TONE = { success: 'success', error: 'error', attention: 'attention' }

/**
 * Stateful snapshot consumer for the workbench: the first snapshot is only a baseline; each later one yields a
 * plan that routes the (deduplicated, ≤3) events to the channels the settings allow. Sound is one chime per
 * snapshot (the highest-priority tone), so three events never play three overlapping chords.
 */
export function createNotificationCenter({ limit = MAX_EVENTS_PER_DIFF } = {}) {
  let view = null
  let seen = new Set()
  return {
    ingest(snap, settings = snap?.settings) {
      if (!snap) return null
      const prev = view
      view = advanceNotifyView(view, snap)
      if (!prev) return { events: [], total: 0, dropped: 0, popup: [], sound: '', desktop: [] }
      const all = collectCompletionEvents(prev, snap)
      const fresh = all.filter(ev => !seen.has(ev.id))
      for (const ev of fresh) seen.add(ev.id) // dropped ones too: they must not resurface on a later snapshot
      if (seen.size > SEEN_LIMIT) seen = new Set([...seen].slice(-Math.floor(SEEN_LIMIT / 2)))
      const events = fresh.slice(0, Math.max(0, limit))
      const s = settings || {}
      return {
        events,
        total: fresh.length,
        dropped: fresh.length - events.length,
        popup: s.notifyPopup !== false ? events : [],
        sound: s.notifySound !== false && events.length > 0 ? events[0].tone : '',
        desktop: s.notifyBrowser === true ? events : [],
      }
    },
    reset() {
      view = null
      seen = new Set()
    },
  }
}

export function toastMessage(ev) {
  const body = String(ev?.body || '').trim()
  return body ? `${ev.title} · ${body.slice(0, 90)}` : String(ev?.title || '')
}

/** Run a plan from createNotificationCenter().ingest against injected channels (App passes the real ones). */
export function executeNotificationPlan(plan, { notify, chime = playNotificationChime, desktop = showBrowserNotification, onOpen } = {}) {
  const done = { popup: 0, sound: false, desktop: 0 }
  if (!plan) return done
  for (const ev of plan.popup || []) {
    notify?.(toastMessage(ev), TOAST_TONE[ev.tone] || 'info', ev)
    done.popup++
  }
  if (plan.sound) done.sound = Boolean(chime(plan.sound))
  for (const ev of plan.desktop || []) {
    const ok = desktop({ title: ev.title, body: ev.body, tag: ev.id, onClick: () => onOpen?.(ev) })
    if (ok) done.desktop++
  }
  return done
}
