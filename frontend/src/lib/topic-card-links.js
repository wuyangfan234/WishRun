import { REPLY_CARD_PREFIX_RE, REPLY_NON_CARD_PREFIX_RE } from './i18n/zh.js'

// Only resolve visible cards within this conversation. A duplicate number is ambiguous, even if the
// colliding cards have the same title. Never guess from the board filter or a different project.
export function topicCardIndex(todos, topic) {
  const index = new Map()
  if (!topic?.id || !topic.projectId) return index
  for (const card of todos) {
    if (!card.id || card.archived || card.topicId !== topic.id || card.projectId !== topic.projectId) continue
    const key = String(card.number)
    if (/^[1-9]\d*$/.test(key)) index.set(key, index.has(key) ? null : card)
  }
  return index
}

// Called for plain Markdown tokens only. Keep fragments, colours, quantities and issue references literal.
export function cardMentions(text, index) {
  if (!index.size || !text.includes('#')) return []
  const hits = []
  for (const match of text.matchAll(/(?:^|[\s(（、，。；：,;\p{Script=Han}])#([1-9]\d*)(?=$|[\s)）、，。；：,:;！!？?\p{Script=Han}]|\.(?![\w/]))/gu)) {
    const number = match[1]
    const card = index.get(number)
    if (!card) continue
    const end = match.index + match[0].length
    const start = end - number.length - 1
    const prefix = text.slice(Math.max(0, start - 24), start)
    if (REPLY_NON_CARD_PREFIX_RE.test(prefix)) continue
    if ([3, 4, 6, 8].includes(number.length) && !REPLY_CARD_PREFIX_RE.test(prefix)) continue
    hits.push({ start, end, card })
  }
  return hits
}
