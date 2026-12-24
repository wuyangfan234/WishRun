import { kernelText } from './i18n/kernel.js'
import { localeTag, t as translate } from './i18n/index.js'
// API client, SSE stream helpers, Asia/Shanghai time formatters, and theme controller for infinite-code.
import {
  DEFAULT_CONTEXT_WARN_PERCENT as SHARED_DEFAULT_CONTEXT_WARN_PERCENT,
  collectModelWindowsMap as sharedCollectModelWindowsMap,
  evaluateContextThreshold as sharedEvaluateContextThreshold,
  formatContextTokens as sharedFormatContextTokens,
  formatUsedTokens as sharedFormatUsedTokens,
  normalizeContextWarnPercent as sharedNormalizeContextWarnPercent,
  parseContextUsed as sharedParseContextUsed,
  parseContextWindow as sharedParseContextWindow,
  resolveModelContextWindow as sharedResolveModelContextWindow,
} from '../../../src/shared/context-window.mjs'
import { formatEffortLabel } from './agent-avatar.js'
import { formatModelDisplayName } from './workbench-ui.js'

export { formatModelDisplayName }

export const THEME_STORAGE_KEY = 'infinite-code:theme'

const rpcHistory = []

export function getRpcLog() {
  return rpcHistory
}

// #72 Login. Any /api/* answer of 401 + AUTH_REQUIRED (session expired, secret rotated on another device,
// login just switched on) raises this window event; the auth gate in App.jsx swaps the workbench for the login card.
export const AUTH_REQUIRED_EVENT = 'ic:auth-required'

export function noteAuthRequired(status, data) {
  if (status === 401 && data?.code === 'AUTH_REQUIRED' && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AUTH_REQUIRED_EVENT))
  }
}

let lastStreamAuthProbeAt = 0
let authSettingsInFlight = 0
let suppressStreamAuthProbeUntil = 0
let authMutationSeq = 0
const STREAM_AUTH_PROBE_MIN_MS = 2000
const AUTH_SETTINGS_PROBE_GRACE_MS = 1500

function probeAuthAfterStreamError() {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return
  const now = Date.now()
  if (authSettingsInFlight > 0 || now < suppressStreamAuthProbeUntil) return
  if (now - lastStreamAuthProbeAt < STREAM_AUTH_PROBE_MIN_MS) return
  lastStreamAuthProbeAt = now
  const seq = authMutationSeq
  fetch('/api/auth/state', { cache: 'no-store' })
    .then(res => (res.ok ? res.json().catch(() => null) : null))
    .then(data => {
      if (seq !== authMutationSeq || authSettingsInFlight > 0) return
      if (data?.enabled && !data?.authenticated) {
        noteAuthRequired(401, { code: 'AUTH_REQUIRED' })
      }
    })
    .catch(() => {})
}

async function authFetch(path, { method = 'GET', body, signal, withSettingsVersion = false } = {}) {
  const res = await fetch(path, {
    method,
    signal,
    cache: 'no-store',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.ok === false) {
    noteAuthRequired(res.status, data)
    const err = new Error(kernelText(data.error) || translate('api.requestFailedHttp', { status: res.status }))
    err.code = data.code || ''
    err.status = res.status
    err.retryAfterSec = data.retryAfterSec || 0
    throw err
  }
  if (withSettingsVersion) {
    const raw = res.headers.get('X-Settings-Updated-At')
    const revision = raw && /^[1-9]\d*$/.test(raw) ? Number(raw) : null
    data.settingsUpdatedAt = Number.isSafeInteger(revision) ? revision : null
  }
  return data
}

/** `{enabled, authenticated, username, expiresAt, sessionDays, hasPassword}` — never a hash or secret. */
export const fetchAuthState = () => authFetch('/api/auth/state')
export const fetchUpdateCheck = (force, signal) => authFetch(force ? '/api/update-check/refresh' : '/api/update-check', {
  method: force ? 'POST' : 'GET', signal, withSettingsVersion: true,
})
/** #359 Published artifacts. A preview link carries its own credential and lasts an hour. */
export const fetchArtifacts = (filter, signal) => authFetch(`/api/artifacts?${new URLSearchParams(filter)}`, { signal })
export const createArtifactPreview = (id, version, signal) => authFetch(`/api/artifacts/${id}/versions/${version}/preview`, { method: 'POST', body: {}, signal })
export const artifactArchiveUrl = (id, version) => `/api/artifacts/${id}/versions/${version}/archive`
export const login = async (username, password) => {
  authMutationSeq += 1
  const res = await authFetch('/api/login', { method: 'POST', body: { username, password } })
  authMutationSeq += 1
  return res
}
export const logout = () => authFetch('/api/logout', { method: 'POST', body: {} })
export const logoutAllSessions = () => authFetch('/api/auth/logout-all', { method: 'POST', body: {} })
export const saveAuthSettings = async patch => {
  authSettingsInFlight += 1
  authMutationSeq += 1
  try {
    const res = await authFetch('/api/auth/settings', { method: 'POST', body: patch })
    authMutationSeq += 1
    suppressStreamAuthProbeUntil = Date.now() + AUTH_SETTINGS_PROBE_GRACE_MS
    return res
  } finally {
    authSettingsInFlight = Math.max(0, authSettingsInFlight - 1)
  }
}

// #59: the workbench's current view (active topic, page sizes, archived toggle). Sent with every RPC so any `state`
// snapshot the kernel returns is built for what the user is looking at. null = kernel defaults.
let rpcView = null
export function setRpcView(view) {
  rpcView = view && typeof view === 'object' ? { ...view } : null
}
export function getRpcView() {
  return rpcView
}

// Retain the submission time across mergeTopicWindows without serializing it.
export const snapshotSubmittedAt = Symbol('snapshotSubmittedAt')

export async function rpc(name, input = {}, { signal } = {}) {
  const started = Date.now()
  const submittedAt = performance.now()
  let ok = false
  let status = 0
  try {
    const res = await fetch(`/api/rpc/${encodeURIComponent(name)}`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(rpcView ? { input, view: rpcView } : { input }),
    })
    status = res.status
    const data = await res.json().catch(() => ({}))
    if (!res.ok || data.ok === false) {
      noteAuthRequired(res.status, data)
      const err = new Error(kernelText(data.error) || translate('api.rpcFailedHttp', { name, status: res.status }))
      err.code = data.code || ''
      err.status = res.status
      if (data.cardId) err.cardId = data.cardId
      throw err
    }
    const snapshot = data.result?.state ?? data.result
    if (Array.isArray(snapshot?.topics)) snapshot[snapshotSubmittedAt] = submittedAt
    ok = true
    return data.result
  } finally {
    rpcHistory.push({ name, ok, status, ms: Date.now() - started, at: Date.now() })
    if (rpcHistory.length > 200) rpcHistory.shift()
    if (typeof window !== 'undefined') {
      window.__icRpcLog = rpcHistory
    }
  }
}

export async function fetchSystemInfo() {
  const res = await fetch('/api/system/info', { cache: 'no-store' })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.ok === false) {
    noteAuthRequired(res.status, data)
    throw new Error(kernelText(data.error) || translate('api.systemInfoUnavailableHttp', { status: res.status }))
  }
  return data
}

export async function listLocalDirectory(targetPath = '') {
  const qs = targetPath ? `?path=${encodeURIComponent(targetPath)}` : ''
  const res = await fetch(`/api/fs/list${qs}`, { cache: 'no-store' })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.ok === false) {
    noteAuthRequired(res.status, data)
    throw new Error(kernelText(data.error) || translate('api.cannotReadDirectoryHttp', { status: res.status }))
  }
  return data
}

// Shared singleton SSE connection to `/api/messages`: App, TodoDetailDrawer and RunLogPanel all
// subscribe without opening duplicate EventSource sockets. Ref-counted open/close.
const wbEventListeners = new Set()
const wbStatusListeners = new Set()
let wbSource = null
let wbRetryTimer = null
let wbStatus = 'disconnected'

// A source can already be closed before the next status notification reaches React.
export function workbenchStreamDisconnected() {
  return !wbSource || wbSource.readyState === EventSource.CLOSED
}

function broadcastWbStatus(next) {
  wbStatus = next
  for (const onStatus of wbStatusListeners) {
    try {
      if (next === 'connected') onStatus?.('connected')
      else if (next === 'reconnecting') onStatus?.('reconnecting')
      else onStatus?.('disconnected')
    } catch {}
  }
}

function connectWorkbenchSingleton() {
  if (wbSource || wbEventListeners.size === 0) return
  try {
    wbSource = new EventSource('/api/messages')
    wbSource.onopen = () => broadcastWbStatus('connected')
    wbSource.onmessage = evt => {
      try {
        const parsed = JSON.parse(evt.data)
        for (const fn of wbEventListeners) {
          try { fn(parsed) } catch {}
        }
      } catch {}
    }
    wbSource.onerror = () => {
      broadcastWbStatus('reconnecting')
      try { wbSource?.close() } catch {}
      wbSource = null
      probeAuthAfterStreamError()
      if (wbEventListeners.size > 0) {
        if (wbRetryTimer) clearTimeout(wbRetryTimer)
        wbRetryTimer = setTimeout(connectWorkbenchSingleton, 2500)
      }
    }
  } catch {
    broadcastWbStatus('disconnected')
  }
}

function maybeCloseWorkbenchSingleton() {
  if (wbEventListeners.size > 0 || wbStatusListeners.size > 0) return
  if (wbRetryTimer) {
    clearTimeout(wbRetryTimer)
    wbRetryTimer = null
  }
  try { wbSource?.close() } catch {}
  wbSource = null
}

export function openWorkbenchStream(onEvent, onStatus) {
  const evFn = typeof onEvent === 'function' ? onEvent : null
  const stFn = typeof onStatus === 'function' ? onStatus : null
  if (evFn) wbEventListeners.add(evFn)
  if (stFn) {
    wbStatusListeners.add(stFn)
    if (wbSource && wbSource.readyState === 1) {
      try { stFn('connected') } catch {}
    } else if (wbStatus === 'reconnecting') {
      try { stFn('reconnecting') } catch {}
    }
  }
  connectWorkbenchSingleton()
  return () => {
    if (evFn) wbEventListeners.delete(evFn)
    if (stFn) wbStatusListeners.delete(stFn)
    maybeCloseWorkbenchSingleton()
  }
}

export const fetchSession = (id, signal) => authFetch(`/api/sessions/${encodeURIComponent(id)}`, { signal })

// #70: every (re)connect starts with the server's `resumed` frame, which carries the live snapshot of the run
// in flight; the reducer (lib/chat-stream.js applyLiveSnapshot) rebuilds from it and dedupes later frames.
// Reconnect is ours, not EventSource's built-in retry: on error the source is closed and a fresh one is
// opened after a short backoff, so each attempt is a clean "snapshot + increments" connection.
export const SESSION_STREAM_RETRY_MS = [1000, 2000, 4000, 8000]

export function openSessionStream(sessionId, onEvent, { retryMs = SESSION_STREAM_RETRY_MS, EventSourceImpl, getRunId } = {}) {
  if (!sessionId) return () => {}
  const ES = EventSourceImpl || (typeof EventSource !== 'undefined' ? EventSource : null)
  if (!ES) return () => {}
  let closed = false
  let source = null
  let retryTimer = null
  let attempt = 0
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/stream`

  const connect = () => {
    if (closed || (source && source.readyState !== ES.CLOSED)) return
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
    const request = { runId: getRunId?.() || '', submittedAt: performance.now() }
    const connection = new ES(url)
    source = connection
    connection.onmessage = evt => {
      if (closed || source !== connection) return
      attempt = 0
      try {
        const parsed = JSON.parse(evt.data)
        onEvent?.(parsed, request)
      } catch {}
    }
    connection.onerror = () => {
      if (closed || source !== connection) return
      try { source?.close() } catch {}
      source = null
      probeAuthAfterStreamError()
      onEvent?.({ event: 'stream.error', session_id: sessionId })
      const delays = Array.isArray(retryMs) && retryMs.length ? retryMs : SESSION_STREAM_RETRY_MS
      const delay = delays[Math.min(attempt, delays.length - 1)]
      attempt += 1
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = setTimeout(connect, delay)
    }
  }

  connect()
  const close = () => {
    closed = true
    if (retryTimer) clearTimeout(retryTimer)
    try { source?.close() } catch {}
  }
  // A send may beat the reconnect timer. Keep the existing cleanup API.
  close.ensureConnected = connect
  return close
}

export function resolveTheme(pref) {
  if (pref === 'light' || pref === 'dark') return pref
  const prefersDark = typeof window !== 'undefined'
    && window.matchMedia
    && window.matchMedia('(prefers-color-scheme: dark)').matches
  return prefersDark ? 'dark' : 'light'
}

export function readStoredThemePref() {
  try {
    const params = new URLSearchParams(window.location.search)
    const q = params.get('theme')
    if (q === 'light' || q === 'dark' || q === 'system') return q
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (stored === 'light' || stored === 'dark' || stored === 'system') return stored
  } catch {}
  return 'system'
}

export function applyThemePref(pref) {
  const safePref = (pref === 'light' || pref === 'dark' || pref === 'system') ? pref : 'system'
  const resolved = resolveTheme(safePref)
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, safePref)
  } catch {}
  const root = document.documentElement
  root.dataset.theme = resolved
  root.dataset.scheme = resolved
  root.dataset.themePref = safePref
  root.style.colorScheme = resolved
  if (resolved === 'dark') root.classList.add('dark')
  else root.classList.remove('dark')
  return { pref: safePref, resolved }
}

const yearFormatter = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric' })

export function shanghaiYear(ms) {
  const date = new Date(Number(ms))
  return Number.isFinite(date.getTime()) ? Number(yearFormatter.format(date)) : NaN
}

// #349 Building an Intl.DateTimeFormat costs far more than using one, and every message on screen formats a time on
// every render. One instance per locale and shape is enough (at most a handful of keys).
const shanghaiFormatters = new Map()

function shanghaiFormatter({ dateOnly, withYear, includeSeconds }) {
  const tag = localeTag()
  const key = `${tag}|${dateOnly ? 'date' : `${withYear ? 'year' : ''}|${includeSeconds ? 'seconds' : ''}`}`
  let formatter = shanghaiFormatters.get(key)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(tag, dateOnly
      ? { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }
      : {
          timeZone: 'Asia/Shanghai',
          ...(withYear ? { year: 'numeric' } : {}),
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          ...(includeSeconds ? { second: '2-digit' } : {}),
          hourCycle: 'h23',
        })
    shanghaiFormatters.set(key, formatter)
  }
  return formatter
}

// Relative years use the Shanghai calendar. Only schedules opt in to 'auto'.
export function formatShanghaiTime(ms, { includeSeconds = false, dateOnly = false, year = 'never', nowMs = Date.now() } = {}) {
  const n = Number(ms)
  const date = new Date(n)
  if (!(date.getTime() > 0)) return '—'
  try {
    const withYear = year === 'always' || (year === 'auto' && shanghaiYear(n) !== shanghaiYear(nowMs))
    return shanghaiFormatter({ dateOnly, withYear, includeSeconds }).format(date)
  } catch {
    return date.toISOString().slice(0, 16).replace('T', ' ')
  }
}

export function formatTokens(n) {
  const v = Number(n || 0)
  if (!Number.isFinite(v) || v <= 0) return '0'
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`
  return String(Math.round(v))
}

// #75: single source for the per-file upload limit (kernel + frontend); never re-declare it here.
export { MAX_ATTACHMENT_BYTES } from '../../../src/shared/attachment-types.mjs'

export const ALLOWED_IMAGE_MIME_SET = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
])

export function randomLocalId(prefix = 'id') {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(6)
      crypto.getRandomValues(bytes)
      const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
      return `${prefix}-${hex}`
    }
  } catch {}
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export function formatFileSize(bytes) {
  const n = Number(bytes || 0)
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${Math.round(n)} B`
}

export function isSupportedImageFile(file) {
  if (!file) return false
  const mime = String(file.type || '').split(';')[0].trim().toLowerCase()
  if (mime && ALLOWED_IMAGE_MIME_SET.has(mime)) return true
  const name = String(file.name || '').toLowerCase()
  if (!mime && /\.(?:png|jpe?g|webp|gif|svg)$/.test(name)) return true
  return false
}

const tabAttachmentUploads = new Map() // id -> { freshUploads: number, dedupHits: number }

export function recordAttachmentUpload(id, deduplicated = false) {
  const cleanId = String(id || '').trim()
  if (!cleanId) return
  const prev = tabAttachmentUploads.get(cleanId) || { freshUploads: 0, dedupHits: 0 }
  if (deduplicated) prev.dedupHits += 1
  else prev.freshUploads += 1
  tabAttachmentUploads.set(cleanId, prev)
}

export function canDeletePendingAttachment(id) {
  const cleanId = String(id || '').trim()
  if (!cleanId) return false
  const entry = tabAttachmentUploads.get(cleanId)
  return Boolean(entry && entry.freshUploads > 0 && entry.dedupHits === 0)
}

export function resetAttachmentUploadTracker() {
  tabAttachmentUploads.clear()
}

export function uploadAttachment(file, { scope = 'message', filename = '', onProgress = null } = {}) {
  const xhr = new XMLHttpRequest()
  let settled = false

  const promise = new Promise((resolve, reject) => {
    const form = new FormData()
    const effectiveName = filename || file?.name || `screenshot-${Date.now()}.png`
    form.append('scope', scope)
    form.append('filename', effectiveName)
    form.append('file', file, effectiveName)

    xhr.open('POST', '/api/attachments', true)

    xhr.upload.onprogress = evt => {
      if (evt.lengthComputable && evt.total > 0) {
        onProgress?.(Math.min(99, Math.round((evt.loaded / evt.total) * 100)))
      }
    }

    xhr.onload = () => {
      if (settled) return
      settled = true
      let data = {}
      try {
        data = JSON.parse(xhr.responseText || '{}')
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && data.ok !== false && data.attachment) {
        recordAttachmentUpload(data.attachment.id, Boolean(data.deduplicated))
        onProgress?.(100)
        resolve(data)
      } else {
        noteAuthRequired(xhr.status, data)
        const err = new Error(kernelText(data.error) || translate('api.uploadFailedHttp', { status: xhr.status }))
        err.code = data.code || ''
        err.status = xhr.status
        reject(err)
      }
    }

    xhr.onerror = () => {
      if (settled) return
      settled = true
      reject(new Error(translate('api.networkErrorUploadingImage')))
    }

    xhr.onabort = () => {
      if (settled) return
      settled = true
      const err = new Error(translate('api.uploadCanceled'))
      err.aborted = true
      reject(err)
    }

    xhr.send(form)
  })

  return {
    promise,
    abort() {
      if (!settled) {
        try { xhr.abort() } catch {}
      }
    },
  }
}

export async function deleteAttachment(id) {
  const cleanId = String(id || '').trim()
  if (!cleanId) return { ok: false, removed: false, fileDeleted: false }
  const res = await fetch(`/api/attachments/${encodeURIComponent(cleanId)}`, {
    method: 'DELETE',
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.ok === false) {
    noteAuthRequired(res.status, data)
    const err = new Error(kernelText(data.error) || translate('api.cannotDeleteAttachmentHttp', { status: res.status }))
    err.code = data.code || ''
    err.status = res.status
    throw err
  }
  return data
}

export async function uploadProjectAvatar(projectId, file) {
  const pid = String(projectId || '').trim()
  if (!pid) throw new Error(translate('api.invalidProjectId'))
  const form = new FormData()
  const name = file?.name || 'avatar.png'
  form.append('filename', name)
  form.append('file', file, name)
  const res = await fetch(`/api/projects/${encodeURIComponent(pid)}/avatar`, {
    method: 'POST',
    body: form,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.ok === false || !data.project) {
    noteAuthRequired(res.status, data)
    const err = new Error(kernelText(data.error) || translate('api.uploadFailedHttp', { status: res.status }))
    err.code = data.code || ''
    err.status = res.status
    throw err
  }
  return data
}

export async function resetProjectAvatar(projectId) {
  const pid = String(projectId || '').trim()
  if (!pid) throw new Error(translate('api.invalidProjectId'))
  const res = await fetch(`/api/projects/${encodeURIComponent(pid)}/avatar`, {
    method: 'DELETE',
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.ok === false) {
    noteAuthRequired(res.status, data)
    const err = new Error(kernelText(data.error) || translate('api.requestFailedHttp', { status: res.status }))
    err.code = data.code || ''
    err.status = res.status
    throw err
  }
  return data
}

export function resolveAbsoluteUrl(url) {
  const raw = String(url || '').trim()
  if (!raw) return ''
  const attMatch = /^attachment:\/\/([A-Za-z0-9_-]{4,64})$/i.exec(raw)
  const normalized = attMatch ? `/api/attachments/${encodeURIComponent(attMatch[1])}` : raw
  if (/^(?:https?:|data:)/i.test(normalized)) return normalized
  if (typeof window !== 'undefined' && window.location?.origin && normalized.startsWith('/')) {
    return `${window.location.origin}${normalized}`
  }
  return normalized
}

export async function copyTextSafe(text) {
  const str = String(text ?? '')
  if (
    typeof navigator !== 'undefined'
    && navigator.clipboard
    && typeof navigator.clipboard.writeText === 'function'
    && (typeof window === 'undefined' || window.isSecureContext)
  ) {
    try {
      await navigator.clipboard.writeText(str)
      return true
    } catch {}
  }
  if (typeof document === 'undefined' || !document.body) return false
  const ta = document.createElement('textarea')
  ta.value = str
  ta.setAttribute('readonly', '')
  ta.style.position = 'fixed'
  ta.style.top = '0'
  ta.style.left = '-9999px'
  ta.style.opacity = '0'
  ta.style.pointerEvents = 'none'
  document.body.appendChild(ta)
  try { ta.focus({ preventScroll: true }) } catch {}
  ta.select()
  try { ta.setSelectionRange(0, str.length) } catch {}
  let ok = false
  try {
    ok = Boolean(document.execCommand('copy'))
  } catch {}
  document.body.removeChild(ta)
  return ok
}

export const copyText = copyTextSafe

async function blobToPngBlob(blob) {
  if (!blob) return null
  if (blob.type === 'image/png') return blob
  // SVG cannot be decoded with createImageBitmap in Chromium; render via Image -> canvas
  if (blob.type === 'image/svg+xml' || typeof createImageBitmap !== 'function') {
    const objUrl = URL.createObjectURL(blob)
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new window.Image()
        el.onload = () => resolve(el)
        el.onerror = reject
        el.src = objUrl
      })
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, img.naturalWidth || img.width || 512)
      canvas.height = Math.max(1, img.naturalHeight || img.height || 512)
      const ctx = canvas.getContext('2d')
      ctx?.drawImage(img, 0, 0, canvas.width, canvas.height)
      return await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
    } finally {
      URL.revokeObjectURL(objUrl)
    }
  }
  const bitmap = await createImageBitmap(blob)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, bitmap.width)
    canvas.height = Math.max(1, bitmap.height)
    const ctx = canvas.getContext('2d')
    ctx?.drawImage(bitmap, 0, 0)
    return await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
  } finally {
    bitmap.close?.()
  }
}

export async function copyImageLink(url) {
  const abs = resolveAbsoluteUrl(url)
  if (!abs) return { ok: false, url: '', message: translate('api.invalidImageLink') }
  const ok = await copyTextSafe(abs)
  return {
    ok,
    url: abs,
    message: ok ? translate('api.imageLinkCopied') : translate('api.cannotCopyLinkCopyManually'),
  }
}

export async function copyImage(url) {
  const raw = String(url || '').trim()
  if (!raw) return { ok: false, mode: 'failed', message: translate('api.invalidImageUrl') }
  const attMatch = /^attachment:\/\/([A-Za-z0-9_-]{4,64})$/i.exec(raw)
  const fetchUrl = attMatch ? `/api/attachments/${encodeURIComponent(attMatch[1])}` : raw
  const fallbackUrl = resolveAbsoluteUrl(fetchUrl)
  const isSecure = typeof window !== 'undefined' && Boolean(window.isSecureContext)
  const canClipboardImage = isSecure
    && typeof navigator !== 'undefined'
    && navigator.clipboard
    && typeof navigator.clipboard.write === 'function'
    && typeof window.ClipboardItem === 'function'

  if (canClipboardImage) {
    try {
      const res = await fetch(fetchUrl)
      if (res.ok) {
        const srcBlob = await res.blob()
        const pngBlob = await blobToPngBlob(srcBlob)
        if (pngBlob) {
          await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': pngBlob })])
          return { ok: true, mode: 'image', message: translate('api.imageCopiedToClipboard') }
        }
      }
    } catch {}
  }

  const ok = await copyTextSafe(fallbackUrl)
  if (ok) {
    return {
      ok: true,
      mode: 'url',
      url: fallbackUrl,
      message: isSecure ? translate('api.browserOrCrossOriginRestrictionsPrevented') : translate('api.imageCopyRequiresASecureContext'),
    }
  }
  return { ok: false, mode: 'failed', message: translate('api.cannotCopyImageOrLinkCopy') }
}

export const PHASE_META = Object.freeze({
  todo: { get label() { return translate('phase.todo') }, tone: 'neutral', column: 'todo' },
  queued: { get label() { return translate('phase.queued') }, tone: 'info', column: 'todo' },
  confirm: { get label() { return translate('phase.confirm') }, tone: 'warn', column: 'todo' },
  building: { get label() { return translate('phase.building') }, tone: 'accent', column: 'active' },
  reviewing: { get label() { return translate('phase.reviewing') }, tone: 'accent', column: 'active' },
  merging: { get label() { return translate('phase.merging') }, tone: 'accent', column: 'active' },
  review: { get label() { return translate('phase.review') }, tone: 'warn', column: 'review' },
  failed: { get label() { return translate('phase.failed') }, tone: 'danger', column: 'review' },
  done: { get label() { return translate('phase.completed') }, tone: 'success', column: 'done' },
  closed: { get label() { return translate('phase.closed') }, tone: 'neutral', column: 'done' },
})

export const KANBAN_COLUMNS = Object.freeze([
  // #41 short lane names (the legacy plugin: 待开始 / 执行中 / 待处理 / 已完成); `hint` names the phases in the tooltip.
  { id: 'todo', get title() { return translate('board.lane.todo') }, get hint() { return translate('api.readyQueuedOrWaitingForPlan') }, phases: ['todo', 'queued', 'confirm'] },
  { id: 'active', get title() { return translate('board.lane.active') }, get hint() { return translate('api.buildsIndependentReviewsAndMerges') }, phases: ['building', 'reviewing', 'merging'] },
  { id: 'review', get title() { return translate('board.lane.review') }, get hint() { return translate('api.awaitingAcceptanceOrFailed') }, phases: ['review', 'failed'] },
  { id: 'done', get title() { return translate('phase.completed') }, get hint() { return translate('api.completedAndClosed') }, phases: ['done', 'closed'] },
])

export const AUTH_MODE_OPTIONS = Object.freeze([
  { value: 'native', get label() { return translate('api.nativeCliLoginDefault') }, get hint() { return translate('api.currentDefaultProfileOrLocalCli') } },
  { value: 'custom', get label() { return translate('agents.customEndpoint') }, get hint() { return translate('api.configureABaseUrlAndCustom') } },
  { value: 'isolated', get label() { return translate('api.isolatedProfileDeprecated') }, get hint() { return translate('api.legacyOnlyEnginesUseTheDefault') } },
])

export const SANDBOX_OPTIONS = Object.freeze([
  { value: 'workspace-write', get label() { return translate('api.workspaceWriteWorkspaceWrite') } },
  { value: 'read-only', get label() { return translate('api.readOnlyReviewReadOnly') } },
  { value: 'full-access', get label() { return translate('api.fullAccessFullAccess') } },
])

// Both editors share one automatic probe per harness. Manual refresh uses
// refresh-harnesses directly and never consults these page-local limits.
// 已知限制：amp、qoder、zcode 这类仅探测版本的引擎，超过 60 秒再次
// 打开菜单仍可能启动一次 --version，后续另卡优化。
const EFFORT_REFRESH_INTERVAL_MS = 60_000
const engineUntil = new Map()
const pendingEffortRefreshes = new Map()
const effortHarnessIds = new Map()

function effortHarness(harnesses, key) {
  if (!Array.isArray(harnesses)) return
  return harnesses.find(h => h?.id === key || h?.engine === key)
}

async function discoverEfforts(harness, request) {
  let id = harness
  try {
    const scoped = await request('get-model-catalog', { harness, refresh: true })
    const row = effortHarness(scoped?.harnesses, harness)
    id = row?.id || harness
    if (row?.engine) effortHarnessIds.set(row.engine, id)
    // An initially empty catalog can reveal the ID while the full read is still pending.
    if (id !== harness) pendingEffortRefreshes.set(id, pendingEffortRefreshes.get(harness))
    return await request('get-model-catalog', {})
  } catch {
    return null
  } finally {
    if (id !== harness) pendingEffortRefreshes.delete(id)
    engineUntil.set(id, Date.now() + EFFORT_REFRESH_INTERVAL_MS)
  }
}

export async function refreshMissingEfforts(harness, levels, request = rpc, harnesses = []) {
  if (!harness || levels.length !== 1) return null
  // Use the existing catalog for simultaneous first opens, then the ID
  // confirmed by discovery even if the next caller only knows the engine name.
  const id = effortHarnessIds.get(harness) || effortHarness(harnesses, harness)?.id || harness
  const pending = pendingEffortRefreshes.get(id)
  if (pending) return pending
  if (Date.now() < (engineUntil.get(id) ?? 0)) return null

  const refresh = discoverEfforts(id, request).finally(() => pendingEffortRefreshes.delete(id))
  pendingEffortRefreshes.set(id, refresh)
  return refresh
}

export const TODO_KIND_META = Object.freeze({
  code: { get label() { return translate('api.code') }, tone: 'neutral' },
  feature: { get label() { return translate('api.feature') }, tone: 'neutral' },
  bug: { get label() { return translate('api.bug') }, tone: 'danger' },
  question: { get label() { return translate('api.researchQA') }, tone: 'info' },
  content: { get label() { return translate('api.writing') }, tone: 'info' },
  deploy: { get label() { return translate('api.deployment') }, tone: 'warn' },
  research: { get label() { return translate('api.research') }, tone: 'info' },
  ops: { get label() { return translate('api.operations') }, tone: 'warn' },
})

export function isCodeKind(kind) {
  const k = String(kind || '').trim().toLowerCase()
  return k === 'code' || k === 'feature' || k === 'bug'
}

export const DEFAULT_CONTEXT_WARN_PERCENT = SHARED_DEFAULT_CONTEXT_WARN_PERCENT

export function parseContextWindow(raw) {
  return sharedParseContextWindow(raw) ?? null
}

export function parseContextUsed(raw) {
  return sharedParseContextUsed(raw)
}

export function normalizeContextWarnPercent(raw, fallback = DEFAULT_CONTEXT_WARN_PERCENT) {
  return sharedNormalizeContextWarnPercent(raw, fallback)
}

export function formatContextWindowLabel(tokens) {
  return sharedFormatContextTokens(tokens)
}

export function formatContextUsedLabel(tokens) {
  return sharedFormatUsedTokens(tokens)
}

export function resolveModelContextWindow(modelWindows = null, modelId = '', catalogModels = []) {
  const target = String(modelId || '').trim()
  if (!target) return null
  const combined = {
    ...sharedCollectModelWindowsMap(modelWindows),
    ...sharedCollectModelWindowsMap(catalogModels),
  }
  return sharedResolveModelContextWindow(combined, target) ?? null
}

export function evaluateContextStatus({
  contextWindow = null,
  contextUsed = null,
  warnPercent = DEFAULT_CONTEXT_WARN_PERCENT,
} = {}) {
  const res = sharedEvaluateContextThreshold({
    contextUsed,
    contextWindow,
    warnPercent,
  })
  const known = res.contextWindow !== null
  return {
    known,
    status: res.status,
    contextWindow: res.contextWindow,
    contextUsed: res.contextUsed,
    windowLabel: known ? formatContextWindowLabel(res.contextWindow) : translate('common.unknown'),
    usedLabel: res.contextUsed !== null ? formatContextUsedLabel(res.contextUsed) : '',
    percent: res.percent,
    thresholdPercent: res.thresholdPercent,
    shouldWarn: res.shouldWarn,
    advice: res.advice,
  }
}

export function formatActiveModelLabel(
  modelState,
  agent = null,
  activeConfigId = '',
  { modelWindows = null, warnPercent = DEFAULT_CONTEXT_WARN_PERCENT, catalogModels = [] } = {},
) {
  const ms = modelState && typeof modelState === 'object' ? modelState : null
  const cfg = activeConfigId && Array.isArray(agent?.modelConfigs)
    ? agent.modelConfigs.find(c => c.id === activeConfigId)
    : (agent?.modelConfigs?.[0] || null)
  const model = ms?.actualModelId || ms?.requestedModel || cfg?.model || agent?.model || ''
  const effort = ms?.requestedEffort === '' ? '' :
    (ms?.currentEffort || (ms?.requestedEffort ?? cfg?.effort ?? agent?.effort ?? ''))
  const unsupported = Boolean(ms?.unsupported || ms?.effortStatus === 'unsupported')
  const contextWindow = parseContextWindow(ms?.contextWindow)
    ?? (!ms?.unsupported ? resolveModelContextWindow(modelWindows, model, catalogModels) : null)
  const contextUsed = parseContextUsed(ms?.contextUsed)
  const contextStatus = evaluateContextStatus({ contextWindow, contextUsed, warnPercent })
  if (!model && !effort && contextWindow === null && contextUsed === null) return null
  const displayName = formatModelDisplayName(model)
  const shortModel = displayName.length > 42 ? `${displayName.slice(0, 41)}…` : displayName
  return {
    model: shortModel,
    displayName: shortModel,
    fullModel: model,
    effort,
    effortLabel: formatEffortLabel(effort),
    unsupported,
    effortStatus: ms?.effortStatus || '',
    reason: ms?.reason || ms?.effortReason || '',
    contextWindow,
    contextWindowLabel: contextStatus.windowLabel,
    contextUsed,
    contextStatus,
  }
}

export const PROJECT_ACCENTS = Object.freeze([
  '#67B970',
  '#245232',
  '#4E9A57',
  '#2D6A68',
  '#A6751D',
  '#B4593C',
  '#6E4F6A',
  '#4B6A53',
])
