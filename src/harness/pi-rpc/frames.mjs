// Pure translations between Pi's RPC payloads and the kernel's shapes (docs/{rpc,json,message-types,mcp}.md of Pi 1.4.0).
import { TOKEN_COUNTER_KEYS, parseTokenCount } from '../../shared/usage-accounting.mjs'
import { clip } from './process.mjs'

const isObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

/** Pi's built-in tools by what they do. Anything else (MCP tools, powershell) stays `other`: a read-only session
 * lets an `other` call pass only when it is one of the kernel's listed read-only tools. */
const TOOL_KINDS = new Map([
  ['read', 'read'], ['grep', 'search'], ['find', 'search'], ['ls', 'search'],
  ['bash', 'execute'], ['edit', 'edit'], ['write', 'edit'],
])

/** Pi registers a tool as `mcp__<server>__<tool>` with `-` in the server name turned into `_`; undo that. */
export function kernelToolName(piName, serverNames = []) {
  const name = String(piName || '')
  for (const server of serverNames) {
    const prefix = `mcp__${server.replaceAll('-', '_')}__`
    if (name.startsWith(prefix) && name.length > prefix.length) return `mcp__${server}__${name.slice(prefix.length)}`
  }
  return name
}

/** The approval extension's question (JSON text) → the toolCall evaluatePermissionPolicy reads; null = unreadable. */
export function policyToolCall(message, serverNames = []) {
  let ask
  try { ask = JSON.parse(message) } catch { return null }
  if (!isObject(ask) || typeof ask.toolName !== 'string' || !ask.toolName) return null
  const name = kernelToolName(ask.toolName, serverNames)
  return { toolCallId: String(ask.toolCallId || ''), name, title: name, kind: TOOL_KINDS.get(ask.toolName) || 'other', rawInput: isObject(ask.input) ? ask.input : {} }
}

/** Text of a content list (or a plain string); an image leaves a marker, its data never reaches the transcript. */
export function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(c => (c?.type === 'text' ? String(c.text ?? '') : c?.type === 'image' ? `[image ${c.mimeType || ''}]` : '')).filter(Boolean).join('\n')
}

export const modelId = model => (model?.provider && model?.id ? `${model.provider}/${model.id}` : '')

export function modelInfo(model) {
  const id = modelId(model)
  if (!id) return null
  const contextWindow = parseTokenCount(model.contextWindow)
  return { id, name: String(model.name || model.id), provider: String(model.provider), ...(contextWindow ? { contextWindow } : {}) }
}

/**
 * The catalog entry a configured (provider, model) names, or null. `model` may be Pi's own id (`claude-x`, or an id
 * with a slash such as OpenRouter's `vendor/x`) or the `provider/id` the kernel lists. Without a provider a bare id
 * must be unique: two providers offering it is a question for the user.
 */
export function findModel(models, { provider = '', model = '' }) {
  const own = models.filter(x => !provider || x.provider.toLowerCase() === provider.toLowerCase())
  const exact = own.find(x => provider && x.id === `${x.provider}/${model}`) || own.find(x => x.id === model)
  if (exact) return exact
  const bare = own.filter(x => x.id === `${x.provider}/${model}`)
  return bare.length === 1 ? bare[0] : null
}

/** One assistant message's usage in the kernel's counter names. Pi's `input` excludes the cache, `output` includes reasoning. */
function usageCounts(usage) {
  if (!isObject(usage)) return null
  return {
    inputTokens: parseTokenCount(usage.input), outputTokens: parseTokenCount(usage.output),
    cacheReadTokens: parseTokenCount(usage.cacheRead), cacheWriteTokens: parseTokenCount(usage.cacheWrite),
    thoughtTokens: parseTokenCount(usage.reasoning), totalTokens: parseTokenCount(usage.totalTokens),
  }
}

/** Sum over the model calls of a turn; a counter Pi never reported stays null. */
export function addUsage(total, usage) {
  const counts = usageCounts(usage)
  if (!counts) return total
  const sum = {}
  for (const k of TOKEN_COUNTER_KEYS) sum[k] = counts[k] === null ? total?.[k] ?? null : (total?.[k] ?? 0) + counts[k]
  return sum
}

/** Tokens the last model call held in context, or 0 when Pi reported none. */
export const contextTokens = usage => usageCounts(usage)?.totalTokens || 0

/** How a finished assistant message ends its turn: `{ stopReason, error }`. */
export function messageOutcome(message) {
  const reason = String(message?.stopReason || '')
  if (reason === 'error') return { stopReason: '', error: String(message.errorMessage || 'the model call failed without a message') }
  if (reason === 'deferred') return { stopReason: '', error: 'the provider deferred the response; Pi has no answer for this turn' }
  return { stopReason: reason === 'length' ? 'max_tokens' : 'end_turn', error: '' }
}

/** One line naming a tool call in the run log. */
export const callLabel = call => clip([call.name, typeof call.rawInput.command === 'string' ? call.rawInput.command.replace(/\s+/g, ' ') : ''].filter(Boolean).join(': '), 160)
