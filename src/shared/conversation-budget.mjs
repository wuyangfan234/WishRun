// 单页历史、整卡会话各自的 UTF-8 JSON 上限。预留分页字段和定长截断说明的空间。
export const CONVERSATION_BUDGET = 500_000
export const PAGE_OVERHEAD = 512

export const jsonBytes = value => Buffer.byteLength(JSON.stringify(value))

// 单条也可能超过整页。优先保留正文，旧工具明细先让位，再裁推理和正文。
// measure 还可以计算 MCP 把 JSON 放进 text 字段时增加的转义字节。
function fitRecord(item, room, measure) {
  const out = { ...item, truncated: true }
  if (Array.isArray(out.tool_calls)) out.toolCallsCount = out.tool_calls.length
  delete out.tool_calls
  if (out.tools) out.tools = []
  if (measure(out) <= room) return out
  for (const key of ['reasoning', 'content', 'text']) {
    const text = out[key]
    if (!text) continue
    out[key] = ''
    const available = room - measure(out)
    if (available < 0) continue
    const marker = '…（已截断）'
    const stringBudget = available + measure('')
    let lo = 0
    let hi = Math.min(text.length, available)
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (measure(text.slice(0, mid) + marker) <= stringBudget) lo = mid
      else hi = mid - 1
    }
    if (lo && /[\uD800-\uDBFF]/.test(text[lo - 1])) lo--
    if (lo) out[key] = text.slice(0, lo) + marker
    return out
  }
  // 异常的超长标识符也不能阻塞下一页。
  return { truncated: true, content: '（消息元数据超限，已截断）' }
}

// 输入按读取优先级排列。按行计费，遇到下一条放不下就停止读取 SQLite。
export function takeMessages(rows, room, measure = jsonBytes) {
  const messages = []
  let omittedBytes = 0
  for (const row of rows) {
    const cost = measure(row) + (messages.length ? 1 : 0)
    if (cost > room) {
      if (messages.length) break
      const clipped = fitRecord(row, room, measure)
      omittedBytes = cost - measure(clipped)
      messages.push(clipped)
      break
    }
    messages.push(row)
    room -= cost
  }
  return { messages, omittedBytes }
}

export function truncationNotice(omittedMessages, omittedBytes, omittedReviewMessages) {
  if (!omittedMessages && !omittedReviewMessages && !omittedBytes) return {}
  const counts = omittedReviewMessages === undefined
    ? `${omittedMessages} 条消息`
    : `${omittedMessages} 条构建消息、${omittedReviewMessages} 条审查消息`
  const details = omittedBytes ? `，超大记录共裁去 ${omittedBytes} 字节` : ''
  return {
    truncated: true, omittedMessages, omittedBytes,
    ...(omittedReviewMessages === undefined ? {} : { omittedReviewMessages }),
    truncationNote: `会话已截断，因字节预算省略 ${counts}${details}。`,
  }
}
