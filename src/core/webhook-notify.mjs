import { createHmac } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { redactText } from '../shared/redact.mjs'; import { BRAND_NAME } from '../shared/brand.mjs'
import { isDeployKind } from './text-deliverable.mjs'
import { formatTopicCode } from '../shared/topic-code.mjs'

// #77: the second channel is Server酱 (Turbo). The retired generic webhook keeps its stored row
// (`notifications_json.webhook`) untouched and is never sent; see `legacyWebhook` below.
const CHANNELS = ['feishu', 'serverchan']
const SERVERCHAN_BASE = 'https://sctapi.ftqq.com'
const SENDKEY_RE = /^SCT[0-9A-Za-z]{6,}$/
const EVENTS = new Map([
  ['core.todo.question', 'ask_user'],
  ['core.topic.waiting', 'ask_user'],
  ['core.todo.plan.ready', 'ask_user'],
  ['core.todo.merged', 'merged'],
  ['core.todo.gate.failed', 'gate_failed'],
  ['core.todo.build.failed', 'build_failed'],
  ['core.todo.merge.failed', 'merge_failed'],
  ['core.todo.created', 'deploy_pending'],
  ['core.todo.deploy.pending', 'deploy_pending'],
])
const CARD_EVENTS = new Set(['core.card.created', 'core.card.revised'])
const CARD_NOTIFY_KINDS = new Set(['decision', 'plan', 'delivery'])
const CARD_IGNORED_TRIGGERS = new Set(['auto_merged_summary', 'delivery_facts_drifted'])
const HUMAN_DELIVERY_ACTIONS = new Set([
  'confirm_ui',
  'approve_merge',
  'approve_deploy',
  'confirm_plan',
  'complete',
  'request_changes',
])
const NON_DEPLOY_HUMAN_DELIVERY_ACTIONS = new Set([
  'confirm_ui',
  'approve_merge',
  'confirm_plan',
  'complete',
  'request_changes',
])
const LABELS = {
  ask_user: '需你拍板', merged: '任务已合入', gate_failed: '测试门禁失败',
  build_failed: '构建失败', merge_failed: '合入失败', deploy_pending: '部署待放行', test: '测试通知',
}
const MASK = '****'
function maskUrl(value) {
  if (!value) return ''
  const url = new URL(value)
  // Custom endpoints can put a token in a subdomain too.
  const host = ['open.feishu.cn', 'open.larksuite.com', 'localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? url.host : '…'
  return url.protocol + '//' + host + '/…/' + MASK
}
const maskValue = value => value ? MASK : ''
const maskKey = key => key ? 'SCT' + MASK : ''
const invalid = () => { throw Object.assign(new Error('Invalid notification settings'), { status: 400 }) }
// Errors whose message never contains the input and can pass the RPC boundary as is.
const safeError = (message, extra = {}) => Object.assign(new Error(message), { status: 400, safe: true, ...extra })
const retired = () => {
  throw safeError('通用 Webhook 已下线，请使用 Server酱 通道', { code: 'NOTIFY_CHANNEL_RETIRED' })
}
const badSendKey = () => {
  throw safeError('只填 SendKey（SCT 开头）或整条 .send 链接，不要填 sct.ftqq.com 网页地址', { code: 'NOTIFY_SENDKEY_INVALID' })
}

function endpoint(value) {
  if (value === '') return ''
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || value.includes(MASK)) invalid()
  const url = new URL(value)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) invalid()
  return url.href
}

// Accept a bare SendKey or the whole `https://sctapi.ftqq.com/<KEY>.send` address. The web console
// (sct.ftqq.com) and referral pages are not the API and are rejected with a message saying so.
function sendKey(value) {
  if (value === '') return ''
  if (typeof value !== 'string' || value.length > 512 || value.includes(MASK)) badSendKey()
  const text = value.trim()
  if (SENDKEY_RE.test(text) && text.length <= 128) return text
  let url
  try { url = new URL(text) } catch { badSendKey() }
  const key = /^\/(SCT[0-9A-Za-z]{6,})\.send$/.exec(url.pathname)?.[1]
  if (url.protocol !== 'https:' || url.hostname !== 'sctapi.ftqq.com' || url.username || url.password || !key || key.length > 128) badSendKey()
  return key
}

// '' = the channel chosen on the Server酱 website. Otherwise one or two channel numbers ("9" or "9|66").
function serverchanChannel(value) {
  const text = typeof value === 'number' ? String(value) : value
  if (typeof text !== 'string' || !/^(?:\d{1,3}(?:\|\d{1,3})?)?$/.test(text)) invalid()
  return text
}

function publicSettings(settings, legacyWebhookConfigured) {
  const { feishu, serverchan } = settings
  return {
    ...settings,
    feishu: { ...feishu, url: maskUrl(feishu.url), secret: maskValue(feishu.secret) },
    serverchan: { ...serverchan, key: maskKey(serverchan.key) },
    legacyWebhookConfigured,
  }
}

// Only reuse masked values for the original destination and header name. Validation errors from
// Node's URL/header parsers may contain the input, so replace them at the RPC boundary.
function normalize(patch, previous = {}) {
  const bool = value => typeof value === 'boolean' ? value : invalid()
  const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max ? value : invalid()
  const time = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : invalid()
  const events = {}
  for (const key of EVENTS.values()) events[key] = bool(patch.events?.[key] ?? previous.events?.[key] ?? false)
  const quiet = { enabled: false, start: '23:00', end: '08:00', ...previous.quiet, ...patch.quiet }
  if (quiet.enabled && quiet.start === quiet.end) invalid()
  const origin = endpoint(patch.boardOrigin ?? previous.boardOrigin ?? '')
  if (origin && new URL(origin).origin + '/' !== origin) invalid()
  const settings = {
    events, boardOrigin: origin ? new URL(origin).origin : '',
    quiet: { enabled: bool(quiet.enabled), start: time(quiet.start), end: time(quiet.end) },
    windowMinutes: integer(patch.windowMinutes ?? previous.windowMinutes ?? 10, 1, 1440),
    minIntervalSec: integer(patch.minIntervalSec ?? previous.minIntervalSec ?? 30, 0, 3600),
  }
  const old = previous.feishu || {}
  const input = patch.feishu || {}
  const url = input.url === undefined || input.url === maskUrl(old.url) ? old.url || '' : endpoint(input.url)
  const enabled = bool(input.enabled ?? old.enabled ?? false)
  if (enabled && !url) invalid()
  const reuse = !!url && url === old.url
  if (url && !reuse && input.secret === MASK) invalid()
  const secret = input.secret === undefined || input.secret === MASK ? (reuse && old.secret) || '' : input.secret
  if (typeof secret !== 'string' || secret.length > 1024) invalid()
  settings.feishu = { enabled, url, secret }

  const prior = previous.serverchan || {}
  const sc = patch.serverchan || {}
  const key = sc.key === undefined || (!!prior.key && sc.key === maskKey(prior.key)) ? prior.key || '' : sendKey(sc.key)
  const on = bool(sc.enabled ?? prior.enabled ?? false)
  if (on && !key) badSendKey()
  settings.serverchan = {
    enabled: on, key,
    channel: serverchanChannel(sc.channel ?? prior.channel ?? ''),
    short: bool(sc.short ?? prior.short ?? false),
  }
  return settings
}

function silent({ enabled, start, end }, at) {
  if (!enabled) return false
  const now = new Date(at + 8 * 3600_000).toISOString().slice(11, 16) // Asia/Shanghai
  return start < end ? now >= start && now < end : now >= start || now < end
}

function classifyCardNotification(payload, db) {
  const card = payload?.card
  if (!card || typeof card !== 'object' || !card.id) return null
  if (card.status !== 'open') return null
  if (!CARD_NOTIFY_KINDS.has(card.kind)) return null
  const trigger = String(payload?.trigger || '')
  if (CARD_IGNORED_TRIGGERS.has(trigger)) return null

  // Safely resolve linked todo / topic / project; missing DB records must never throw.
  let todo = null
  if (card.todoId) {
    try { todo = db.getTodo(card.todoId) || null } catch {}
  }
  let topic = null
  if (card.topicId) {
    try { topic = db.getTopic(card.topicId) || null } catch {}
  }
  let relatedTopic = null
  if (!topic && todo?.topicId) {
    try { relatedTopic = db.getTopic(todo.topicId) || null } catch {}
  }
  const projectId = card.projectId || todo?.projectId || topic?.projectId || relatedTopic?.projectId || ''
  let project = null
  if (projectId) {
    try { project = db.getProject(projectId) || null } catch {}
  }

  const actionIds = Array.isArray(card.actions)
    ? card.actions.map(a => String(a?.id || '').trim()).filter(Boolean)
    : []
  const availActions = Array.isArray(card.facts?.availableActions)
    ? card.facts.availableActions.map(id => String(id || '').trim()).filter(Boolean)
    : []
  const ds = card.facts?.deliveryState && typeof card.facts.deliveryState === 'object'
    ? card.facts.deliveryState
    : null

  let event = ''
  if (card.kind === 'decision') {
    event = 'ask_user'
  } else if (card.kind === 'plan') {
    if (actionIds.length > 0 && actionIds.every(id => id === 'acknowledge')) return null
    event = 'ask_user'
  } else if (card.kind === 'delivery') {
    if (card.facts?.todo?.mergeCommitSha && !ds?.deployPending) return null
    const hasDeployAction = actionIds.includes('approve_deploy') || (!actionIds.length && availActions.includes('approve_deploy'))
    const hasNonDeployAction = actionIds.some(id => NON_DEPLOY_HUMAN_DELIVERY_ACTIONS.has(id))
      || (!actionIds.length && availActions.some(id => NON_DEPLOY_HUMAN_DELIVERY_ACTIONS.has(id)))
    const deployFlagged = Boolean(ds?.deployPending || hasDeployAction)
    if (deployFlagged) {
      const todoDeployClosed = Boolean(todo && (todo.deployApprovedAt || ['done', 'closed'].includes(todo.phase)))
      const projectNeedsHumanDeploy = project ? Boolean(project.requireHumanForDeploy) : true
      if (!todoDeployClosed && projectNeedsHumanDeploy) {
        event = 'deploy_pending'
      } else if (hasNonDeployAction) {
        event = 'ask_user'
      } else {
        return null
      }
    } else {
      const hasPendingDeliveryState = Boolean(
        ds?.uiConfirmPending
        || ds?.unreviewedMergePending
        || ds?.reasons?.includes('manual_merge')
        || ds?.reasons?.includes('ready_to_complete'),
      )
      const hasHumanAction = actionIds.length > 0
        ? actionIds.some(id => HUMAN_DELIVERY_ACTIONS.has(id))
        : (availActions.some(id => HUMAN_DELIVERY_ACTIONS.has(id)) || hasPendingDeliveryState)
      if (!hasHumanAction) return null
      event = 'ask_user'
    }
  }
  if (!event) return null
  const subjectId = todo?.id || topic?.id || card.id
  return { event, todo, topic, relatedTopic, project, card, subjectId }
}

function payloadFor(event, { todo, topic, relatedTopic, question, card, testGate, errorCode }, project, origin, at) {
  // Keep raw errors, transcripts, specs, repository paths and model state out of external payloads.
  const text = value => redactText(String(value || '')).replace(/[\r\n]+/g, ' ').slice(0, 180)
  // A topic event names its own topic; a card event the topic that manages the card (number and redacted title only).
  const named = topic || relatedTopic || null
  const topicNumber = Number(named?.number) > 0 ? Number(named.number) : 0
  const failure = event.endsWith('_failed')
  const code = event === 'gate_failed' ? `exit_${testGate?.exitCode ?? 'unknown'}` : errorCode
  const cardId = card?.id ? String(card.id) : ''
  let query = ''
  if (todo) query = '?todo=' + encodeURIComponent(todo.id) + (cardId ? '&card=' + encodeURIComponent(cardId) : '')
  else if (topic) query = '?topic=' + encodeURIComponent(topic.id) + (cardId ? '&card=' + encodeURIComponent(cardId) : '')
  else if (cardId) query = '?card=' + encodeURIComponent(cardId)
  else if (relatedTopic) query = '?topic=' + encodeURIComponent(relatedTopic.id)
  const result = {
    event, at: new Date(at).toISOString(),
    project: project ? { id: project.id, name: text(project.displayName || project.name) } : null,
    todo: todo ? { id: todo.id, number: todo.number, title: text(todo.title), phase: todo.phase } : null,
    topic: named ? { id: named.id, number: topicNumber, code: formatTopicCode(topicNumber), title: text(named.title) } : null,
    card: cardId ? { id: cardId, kind: String(card.kind || ''), title: text(card.title) } : null,
    sessions: [todo?.sessionId, todo?.reviewSessionId, topic?.sessionId].filter(Boolean),
    summary: LABELS[event], count: 1,
    link: origin + '/' + query,
  }
  if (event === 'merged') {
    result.mergeCommitSha = todo.mergeCommitSha.slice(0, 8)
    result.branchName = text(todo.branchName)
    result.baseBranch = text(todo.baseBranch)
    result.summary += ` · ${result.branchName} → ${result.baseBranch} (${result.mergeCommitSha})`
  } else if (failure) {
    result.errorCode = /^[\w.-]{1,80}$/.test(code || '') ? String(code) : event
    result.summary += ' · ' + result.errorCode
  } else if (event === 'ask_user') {
    result.summary += ' · ' + text(question?.title || card?.title || '方案待确认')
  } else if (event === 'deploy_pending' && !todo && card?.title) {
    result.summary += ' · ' + text(card.title)
  }
  return result
}

// 「T-70 Title」; a topic from before numbering shows its title only.
function topicLine(data) {
  return data.topic ? [data.topic.code, data.topic.title].filter(Boolean).join(' ') : ''
}

function feishuBody(data, secret, now) {
  const title = data.todo ? `#${data.todo.number} ${data.todo.title}` : ''
  const topic = topicLine(data) ? `话题 ${topicLine(data)}` : ''
  const text = [data.project?.name, title, topic, data.summary, data.count > 1 ? `共 ${data.count} 次` : '', data.link].filter(Boolean).join('\n')
  const body = { msg_type: 'text', content: { text } }
  if (secret) {
    body.timestamp = String(Math.floor(now / 1000))
    body.sign = createHmac('sha256', body.timestamp + '\n' + secret).digest('base64')
  }
  return body
}

// Cut by code point so a title never ends in half of a surrogate pair; the ellipsis counts toward the limit.
function clip(text, max) {
  const chars = Array.from(text)
  return chars.length <= max ? text : chars.slice(0, max - 1).join('') + '…'
}

function clipBytes(text, max) {
  if (Buffer.byteLength(text) <= max) return text
  let out = ''
  let size = 0
  for (const ch of text) {
    const n = Buffer.byteLength(ch)
    if (size + n > max - 3) break
    out += ch
    size += n
  }
  return out + '…'
}

// Server酱 free accounts only display the title, so it carries the event and card. `desp` is Markdown
// built from the same redacted payload as Feishu: no raw errors, transcripts or repository paths.
function serverchanBody(data, target) {
  const topicText = topicLine(data)
  const card = data.todo ? `#${data.todo.number} ${data.todo.title}` : topicText || data.card?.title || data.project?.name || BRAND_NAME
  const title = clip((LABELS[data.event] + ' · ' + card).replace(/[\r\n]+/g, ' '), 32)
  // Escape what could turn card text into markup or a link; intraword `_` and mid-line `#` stay readable.
  const escape = value => String(value).replace(/([\\`*[\]<>])/g, '\\$1')
  const lines = [
    data.project && `**项目**：${escape(data.project.name)}`,
    data.todo && `**任务**：${escape(card)}（${escape(data.todo.phase)}）`,
    topicText && `**话题**：${escape(topicText)}`,
    !data.todo && !topicText && data.card?.title && `**卡片**：${escape(data.card.title)}`,
    `**事件**：${escape(data.summary)}`,
    data.count > 1 && `**累计**：${data.count} 次`,
    `**时间**：${new Date(Date.parse(data.at) + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')}（北京时间）`,
    `[打开看板](${data.link})`,
  ].filter(line => line !== false && line !== null && line !== undefined)
  const body = { title, desp: clipBytes(redactText(lines.join('\n\n')), 32 * 1024) }
  if (target.short) body.short = clip(data.summary, 64)
  if (target.channel) body.channel = target.channel
  return body
}

// Server酱 answers `{ code, message, data }` with HTTP 200 even on failure. Its message is the only
// readable reason, so it is kept after removing anything shaped like a SendKey.
function serverchanReason(reply, key) {
  const text = typeof reply?.message === 'string' ? reply.message : typeof reply?.info === 'string' ? reply.info : ''
  return redactText(text.split(key).join('SCT' + MASK)).replace(/SCT[0-9A-Za-z]{4,}/g, 'SCT' + MASK)
    .replace(/[\r\n\t]+/g, ' ').trim().slice(0, 120)
}

function serverchanUrl(key) {
  const base = (process.env.INFINITE_CODE_SERVERCHAN_BASE || SERVERCHAN_BASE).replace(/\/+$/, '')
  return base + '/' + encodeURIComponent(key) + '.send'
}

async function post(channel, target, data, now, signal) {
  const feishu = channel === 'feishu'
  const timeout = AbortSignal.timeout(5000)
  let status = 0
  let response
  try {
    response = await fetch(feishu ? target.url : serverchanUrl(target.key), {
      method: 'POST', redirect: 'manual', signal: AbortSignal.any([timeout, signal]),
      headers: { 'Content-Type': feishu ? 'application/json' : 'application/json;charset=utf-8' },
      body: JSON.stringify(feishu ? feishuBody(data, target.secret, now) : serverchanBody(data, target)),
    })
    status = response.status
    if (!response.ok) return { outcome: 'http', status }
    // Both services can report a signature, key or quota failure with HTTP 200.
    const chunks = []
    let size = 0
    for await (const chunk of response.body || []) {
      size += chunk.length
      if (size > 16384) return { outcome: 'rejected', status }
      chunks.push(chunk)
    }
    const reply = JSON.parse(Buffer.concat(chunks).toString())
    if (feishu) {
      if ((reply?.code ?? reply?.StatusCode) !== 0) return { outcome: 'rejected', status }
    } else if (reply?.code !== 0) {
      return { outcome: 'rejected', status, detail: serverchanReason(reply, target.key) }
    }
    return { outcome: 'sent', status }
  } catch {
    return { outcome: timeout.aborted ? 'timeout' : status ? 'rejected' : 'network', status }
  } finally {
    if (response?.body && !response.bodyUsed) await response.body.cancel().catch(() => {})
  }
}

// Per-channel queues keep slow endpoints out of the task lifecycle and out of each other's way.
// The only durable state is the private configuration and a redacted, restart-safe dedup ledger.
export function createWebhookNotifier({ db, clock = Date.now, sleep = delay, log = console, boardOrigin = 'http://127.0.0.1:47100' }) {
  const sql = db.db
  const tails = new Map()
  const lastAttempt = new Map()
  const controllers = new Map(CHANNELS.map(name => [name, new AbortController()]))
  let disposed = false
  let settings
  // The retired generic webhook row is carried through every save unchanged and never sent. Its
  // payload shape differs from Server酱, so it is not migrated (#77).
  let legacyWebhook
  function warn(message, meta) {
    try { log?.warn?.('[notifications] ' + message, meta) } catch {}
  }
  try {
    // #77: redacted, length-capped reason a channel gave for a rejection (Server酱 `message`). Added
    // here rather than in db.mjs migrations so the column lives with the only code that writes it.
    if (!sql.prepare('PRAGMA table_info(notification_deliveries)').all().some(c => c.name === 'detail')) {
      sql.exec("ALTER TABLE notification_deliveries ADD COLUMN detail TEXT NOT NULL DEFAULT ''")
    }
    const stored = JSON.parse(sql.prepare('SELECT notifications_json FROM settings WHERE id = 1').get().notifications_json)
    if (stored?.webhook && typeof stored.webhook === 'object') legacyWebhook = stored.webhook
    settings = normalize(stored)
    sql.prepare("UPDATE notification_deliveries SET outcome = 'cancelled' WHERE outcome = 'queued'").run()
  } catch {
    settings = normalize({})
    warn('configuration unavailable')
  }

  function get() {
    const deliveries = sql.prepare(`SELECT d.id, channel, event, at, count, outcome, status, elapsed_ms AS elapsedMs,
        attempts, detail, t.number AS todoNumber
      FROM notification_deliveries d LEFT JOIN todos t ON t.id = d.subject ORDER BY d.id DESC LIMIT 20`).all()
    return { settings: publicSettings(settings, !!legacyWebhook?.url), deliveries }
  }

  function save(patch) {
    if (patch && typeof patch === 'object' && Object.hasOwn(patch, 'webhook')) retired()
    let next
    try { next = normalize(patch, settings) } catch (err) { if (err?.safe) throw err; invalid() }
    const stored = legacyWebhook ? { ...next, webhook: legacyWebhook } : next
    sql.prepare('UPDATE settings SET notifications_json = ? WHERE id = 1').run(JSON.stringify(stored))
    for (const channel of CHANNELS) {
      if (JSON.stringify(next[channel]) !== JSON.stringify(settings[channel])) {
        // A disabled or replaced endpoint must never receive an old backlog on re-enable.
        controllers.get(channel).abort()
        controllers.set(channel, new AbortController())
      }
    }
    settings = next
    return get()
  }

  function reserve(channel, subject, data, at) {
    const group = data.errorCode ? 'failure' : data.event
    // One failure group per card per window. A code already counted on this card stays muted
    // even after that window. Later occurrences update the first result without a second push.
    if (data.event !== 'test') {
      const previous = sql.prepare(`SELECT id, failure_codes FROM notification_deliveries
        WHERE channel = ? AND subject = ? AND group_key = ? AND outcome != 'cancelled'
          AND (at > ? OR EXISTS (SELECT 1 FROM json_each(failure_codes) WHERE value = ?))
        ORDER BY at DESC LIMIT 1`).get(channel, subject, group, at - settings.windowMinutes * 60000, data.errorCode || '')
      if (previous) {
        const codes = JSON.parse(previous.failure_codes)
        if (data.errorCode && !codes.includes(data.errorCode)) codes.push(data.errorCode)
        sql.prepare('UPDATE notification_deliveries SET count = count + 1, failure_codes = ? WHERE id = ?')
          .run(JSON.stringify(codes), previous.id)
        return null
      }
    }
    return sql.prepare(`INSERT INTO notification_deliveries(channel, subject, event, group_key, failure_codes, at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(channel, subject, data.event, group, JSON.stringify(data.errorCode ? [data.errorCode] : []), at).lastInsertRowid
  }

  function stillPending(data) {
    if (data.card?.id) {
      let liveCard = null
      try { liveCard = db.getCard(data.card.id) } catch {}
      if (!liveCard || liveCard.status !== 'open') return false
    }
    if (data.event !== 'deploy_pending') return true
    if (data.todo?.id) {
      const todo = db.getTodo(data.todo.id)
      return Boolean(todo && !todo.deployApprovedAt && !['done', 'closed'].includes(todo.phase) && db.getProject(todo.projectId)?.requireHumanForDeploy)
    }
    if (data.project?.id) {
      return Boolean(db.getProject(data.project.id)?.requireHumanForDeploy)
    }
    return Boolean(data.card?.id)
  }

  async function deliver(channel, target, data, id, signal) {
    const manual = data.event === 'test'
    let attempts = 0
    let elapsed = 0
    let result = { outcome: 'cancelled', status: 0 }
    while (!signal.aborted) {
      if (!manual) {
        const wait = attempts ? 1000 * 2 ** (attempts - 1)
          : (lastAttempt.get(channel) ?? -Infinity) + settings.minIntervalSec * 1000 - clock()
        if (wait > 0) {
          try { await sleep(wait, undefined, { signal }) }
          catch (err) { if (!signal.aborted) throw err }
        }
        if (signal.aborted || !settings.events[data.event] || silent(settings.quiet, clock()) || !stillPending(data)) {
          result = { outcome: 'cancelled', status: 0 }
          break
        }
      }
      if (!attempts) data.count = sql.prepare('SELECT count FROM notification_deliveries WHERE id = ?').get(id).count
      const started = performance.now()
      if (!manual) lastAttempt.set(channel, clock())
      attempts++
      result = await post(channel, target, data, clock(), signal)
      elapsed += Math.round(performance.now() - started)
      if (manual || result.outcome === 'sent' || attempts >= 4) break
    }
    if (disposed) return
    if (signal.aborted) result = { outcome: 'cancelled', status: 0 }
    sql.prepare(`UPDATE notification_deliveries SET outcome = ?, status = ?, elapsed_ms = ?, attempts = ?, detail = ? WHERE id = ?`)
      .run(result.outcome, result.status, elapsed, attempts, result.detail || '', id)
    if (result.outcome !== 'sent') warn('delivery ended', { channel, event: data.event, attempts, ...result })
    return result
  }

  function enqueue(type, payload) {
    const isCardEvent = CARD_EVENTS.has(type)
    const staticEvent = EVENTS.get(type)
    if (disposed || (!staticEvent && !isCardEvent) || !CHANNELS.some(name => settings[name].enabled)) return
    if (staticEvent) {
      if (!settings.events[staticEvent]) return
      if (staticEvent === 'deploy_pending' && (!payload?.todo || !isDeployKind(payload.todo.kind) || payload.todo.deployApprovedAt)) return
    } else {
      const card = payload?.card
      if (!card || card.status !== 'open' || !CARD_NOTIFY_KINDS.has(card.kind)) return
      if (CARD_IGNORED_TRIGGERS.has(String(payload?.trigger || ''))) return
      if (!settings.events.ask_user && !settings.events.deploy_pending) return
    }
    const at = clock()
    if (silent(settings.quiet, at)) return
    const snapshot = settings
    // No database or network work on the caller's stack. Reserve before draining to count bursts.
    queueMicrotask(() => {
      if (disposed || snapshot !== settings) return
      let resolvedEvent = staticEvent || 'ask_user'
      try {
        let todo = payload?.todo || null
        let topic = payload?.topic || null
        let relatedTopic = null
        let project = null
        let card = payload?.card || null
        let subjectId = ''
        if (isCardEvent) {
          const classified = classifyCardNotification(payload, db)
          if (!classified) return
          resolvedEvent = classified.event
          if (!snapshot.events[resolvedEvent]) return
          todo = classified.todo
          topic = classified.topic
          relatedTopic = classified.relatedTopic
          project = classified.project
          card = classified.card
          subjectId = classified.subjectId
        } else {
          const subject = todo || topic
          if (!subject?.id) return
          subjectId = subject.id
          project = subject.projectId ? db.getProject(subject.projectId) : null
          if (resolvedEvent === 'deploy_pending' && !project?.requireHumanForDeploy) return
          // A card event also names the topic that manages the card, when there is one.
          if (!topic && todo?.topicId) {
            try { relatedTopic = db.getTopic(todo.topicId) } catch {}
          }
        }
        const data = payloadFor(
          resolvedEvent,
          { ...payload, todo, topic, relatedTopic, card },
          project,
          snapshot.boardOrigin || boardOrigin,
          at,
        )
        for (const channel of CHANNELS) {
          const target = snapshot[channel]
          if (!target.enabled) continue
          const id = reserve(channel, subjectId, data, at)
          if (!id) continue
          const { signal } = controllers.get(channel)
          const task = (tails.get(channel) || Promise.resolve())
            .then(() => deliver(channel, target, { ...data }, id, signal))
            .catch(() => { if (!disposed) warn('queue failed', { channel, event: resolvedEvent }) })
          tails.set(channel, task)
        }
      } catch { warn('enqueue failed', { event: resolvedEvent }) }
    })
  }

  async function test(channel) {
    if (channel === 'webhook') retired()
    if (!CHANNELS.includes(channel) || !(channel === 'feishu' ? settings.feishu.url : settings.serverchan.key)) invalid()
    const at = clock()
    const data = payloadFor('test', {}, null, settings.boardOrigin || boardOrigin, at)
    const id = reserve(channel, '', data, at)
    const result = await deliver(channel, settings[channel], data, id, controllers.get(channel).signal)
    return { result, ...get() }
  }

  function dispose() {
    disposed = true
    for (const controller of controllers.values()) controller.abort()
  }

  return { get, save, enqueue, test, dispose, setOrigin(origin) { boardOrigin = origin } }
}
