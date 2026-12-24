// Translate only known kernel UI strings. Keep unrecognized errors, logs and saved fields verbatim.
import { localeTag, t, tZh } from './index.js'
import zh, { DOCTOR_LIST, KERNEL_SEPARATOR, EXTRA_FILES_RE, GATE_FAILURE_RE } from './zh.js'

const keys = new Map(Object.entries(zh)
  .filter(([key]) => key.startsWith('remedy.') || key.startsWith('kernel.'))
  .map(([key, text]) => [text, key]))

// Protocol placeholders have a narrower grammar than arbitrary UI interpolation.
// Escape every literal, match the entire input, and never evaluate backend text.
const integer = /\d+/
const identifier = /[\w./:@+()=-]+/
const money = /(?:[$¥]|[A-Z]{3} )-?\d+(?:\.\d+)?/
const line = /[^\r\n]+?/
const fields = {
  count: integer, min: integer, max: integer, seconds: integer,
  percent: /\d{1,3}(?:\.\d)?/, size: /\d+\.\d{2}/, exit: /-?\d+|null/,
  amount: money, topUp: money, bonus: money, cost: /\$\d+\.\d{2}/, total: /\$\d+\.\d{2}/,
  id: identifier, topic: identifier, code: identifier, actual: identifier,
  command: /[\w./@:+-]+/, sha: /[\da-f]{8}/, status: /\d{3}/,
  version: /[\w.-]+/, minimum: /[\d.]+/, product: /[\w/ .+-]+/,
  time: /[\d :/-]+/, name: line, path: line, value: line, error: line, detail: line,
}
function compileFormat(template) {
  const pattern = template.split(/(\{\w+\})/).map((part, index) => {
    if (index % 2 === 0) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const field = part.slice(1, -1)
    return `(?<${field}>${fields[field].source})`
  }).join('')
  return new RegExp(`^${pattern}$`)
}

const formats = Object.entries(zh)
  .filter(([key]) => key.startsWith('kernelFormat.'))
  .map(([key, template]) => [key, compileFormat(template)])

export function kernelText(value) {
  return formatKernelText(value, 0)
}

// The quota cycle pace line (quota-engine formatCyclePaceSummary) saying consumption runs ahead of the cycle. The
// kernel always sends the Chinese template, so the raw value is matched in full against it, in any UI locale.
const paceAheadFormat = compileFormat(zh['kernelFormat.paceAhead'])
export function isKernelPaceAhead(value) {
  return typeof value === 'string' && paceAheadFormat.test(value.trim())
}

function formatKernelText(value, depth) {
  const key = keys.get(value)
  if (key) return t(key)
  if (localeTag() !== 'en' || depth > 3 || typeof value !== 'string' || !/\p{Script=Han}/u.test(value)) return value
  for (const [id, pattern] of formats) {
    const match = pattern.exec(value)
    if (!match) continue
    const vars = match.groups
    if (vars?.detail) vars.detail = formatDetail(vars.detail, depth + 1)
    if (id === 'kernelFormat.webOutdated') {
      vars.value = vars.value.replace(EXTRA_FILES_RE, (_, count) => t('kernelFormat.extraFiles', { count }))
    }
    return t(id, vars)
  }
  return value
}

const nodeMismatch = 'Node version mismatch: '
const gateVersionErrors = ['gate.readVersion', 'gate.invalidVersion', 'gate.mismatch']
  .map(id => [id, compileFormat(nodeMismatch + zh[id])])

// Only the gate-generated columns are UI. Preserve test names and stdout verbatim.
export function gateSummary(value) {
  if (localeTag() !== 'en' || typeof value !== 'string') return value
  for (const [id, pattern] of gateVersionErrors) {
    const match = pattern.exec(value)
    if (!match) continue
    const vars = match.groups
    if (vars.value === tZh('gate.none')) vars.value = t('gate.none')
    if (vars.error === tZh('gate.nodeLink')) vars.error = t('gate.nodeLink')
    return nodeMismatch + t(id, vars)
  }
  const parts = value.split(' | ')
  if (/^Aborted \(rc=130, .+\)$/.test(parts[0]) && parts[1] === tZh('gate.abort')) {
    parts[1] = t('gate.abort')
  } else if (/^(Failed|Timed out after \d+s) \(rc=-?\d+, .+\)$/.test(parts[0])) {
    const match = GATE_FAILURE_RE.exec(parts[1])
    if (match) {
      const [, count, names, more] = match
      parts[1] = t('gate.failedCases', { count }) + (names ? ' — ' + names : '') + (more ? t('gate.more', { count: more }) : '')
    }
  }
  return parts.join(' | ')
}

// Doctor can concatenate several CLI results, optional tools and per-harness fixes.
export function doctorText(value) {
  if (localeTag() !== 'en' || typeof value !== 'string') return value
  if (keys.has(value)) return kernelText(value)
  const lines = value.split('\n')
  if (lines.every(line => /^\[[\w.-]+\] /.test(line))) {
    return lines.map(line => {
      const split = line.indexOf(' ') + 1
      return line.slice(0, split) + kernelText(line.slice(split))
    }).join('\n')
  }
  const [main, ...extras] = value.split(KERNEL_SEPARATOR)
  const suffix = extras.length ? KERNEL_SEPARATOR + extras.join(KERNEL_SEPARATOR) : ''
  const extra = kernelText(suffix)
  if (suffix && suffix === extra) return kernelText(value)
  const labels = main.split(DOCTOR_LIST)
  const translated = labels.map(label => kernelText(label))
  if (translated.some((label, i) => label === labels[i])) return kernelText(value)
  return translated.join(', ') + extra
}

export function decisionTitle(title) {
  return title === tZh('kernel.askDecision') || title === tZh('kernel.needsDecision')
    ? kernelText(title) : title
}

// Only the kernel's built-in rework decision has this option set and recommendation.
export function reviewQuestion(question) {
  if (question?.title === tZh('kernel.needsDecision')) return { ...question, title: decisionTitle(question.title) }
  if (!Array.isArray(question?.options) || question.recommendation !== tZh('kernel.reviewAdvice') ||
    question.options?.[0]?.id !== 'continue' || question.options?.[1]?.id !== 'review') return question
  return {
    ...question, title: kernelText(question.title),
    why: question.why === tZh('kernel.reviewAgain') ? t('kernel.reviewAgain') : question.why,
    recommendation: t('kernel.reviewAdvice'),
    options: question.options.map(option => ({ ...option, label: kernelText(option.label) })),
  }
}

// The same built-in decision as a card on the Wish Desk.
export function reviewCard(card) {
  const [first, ...rest] = Array.isArray(card?.questions) ? card.questions : []
  if (card?.kind !== 'decision' || !first) return card
  const asked = { title: card.title, why: card.summary, recommendation: card.recommendation, options: first.options }
  const { title, why, recommendation, options } = reviewQuestion(asked)
  if (title === asked.title && options === asked.options) return card
  return {
    ...card, title, summary: why, recommendation,
    questions: [{
      ...first, options,
      prompt: first.prompt === card.title ? title : first.prompt,
      ...(first.why ? { why: first.why === card.summary ? why : first.why } : {}),
      ...(first.recommendation ? { recommendation: first.recommendation === card.recommendation ? recommendation : first.recommendation } : {}),
    }, ...rest],
  }
}

// The schedule audit joins independently produced reasons with a full-width separator.
export function scheduleDetail(value) {
  if (localeTag() !== 'en' || typeof value !== 'string') return value
  return formatDetail(value, 0)
}

function formatDetail(value, depth) {
  const parts = value.split(KERNEL_SEPARATOR)
  if (parts.length === 1) return formatKernelText(value, depth)
  const translated = parts.map(part => formatKernelText(part, depth))
  return translated.every((text, i) => text !== parts[i]) ? translated.join(' · ') : formatKernelText(value, depth)
}

const windowKeys = {
  'kimi-5h': 'kernel.windowFive', 'kimi-7d': 'kernel.windowWeek',
  'codex-5h': 'kernel.windowFive', 'claude-5h': 'kernel.windowFive',
  'codex-7d': 'kernel.windowWeek', 'claude-7d': 'kernel.windowWeek',
  'claude-sonnet-7d': 'kernel.sonnetWeekly',
}

export function quotaWindowName(window) {
  // Some Codex plans override the default duration behind the same ID.
  const known = Object.hasOwn(windowKeys, window?.id)
  const minutes = Number(window?.windowMinutes)
  if (known && (!minutes || minutes === (window.id.endsWith('-5h') ? 300 : 10080))) return t(windowKeys[window.id])
  return kernelText(window?.name || window?.label)
}

export function cardErrorText({ lastError, lastErrorRemedy }) {
  return lastErrorRemedy
    ? t('card.errorWithRemedy', { lastError, lastErrorRemedy: kernelText(lastErrorRemedy) })
    : lastError
}

export function quotaName(provider) {
  const key = 'quotaProvider.' + provider?.provider
  const original = provider?.label
  if (provider?.id === 'qp-' + provider?.provider && original && original === zh[key]) return t(key)
  return original
}

const roleKeys = {
  'agent-chief': 'agents.workspaceLead',
  'agent-builder': 'avatar.fullStackDeveloper',
  'agent-reviewer': 'avatar.independentCodeReview',
}

export function roleName(agent) {
  if (!agent?.id) return agent?.roleLabel ?? ''
  const key = roleKeys[agent.id]
  return key && agent.roleLabel === tZh(key) ? t(key) : agent.roleLabel
}
