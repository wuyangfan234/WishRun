// @tier unit
// #416 总管换会话的携带包：超过 300 字的消息保留开头约 1/3 和结尾约 2/3。
// 改前只留开头 300 字，消息末尾的结论和「待你拍板」会被切掉，新会话不知道还有事没定。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CARRY_PACK_MESSAGE_CHARS, buildChiefCarryPack } from '../src/core/prompts.mjs'
import { clampText } from '../src/core/diff-budget.mjs'

const LIMIT = 300
const HEADING = '### 最近对话摘要\n'
const FOOTER = '\n- （以上有 '
const GAP = /…（中间省略 (\d+) 字，原文 (\d+) 字，可用工具查原文）…/

/** Text in which every position is recognisable: 「0;1;2;…」, cut to exactly `n` chars. */
const numbered = n => { let s = ''; for (let i = 0; s.length < n; i += 1) s += `${i};`; return s.slice(0, n) }
const packOf = messages => buildChiefCarryPack({ topic: { id: 't-1', title: '话题' }, messages })

/** What one message looks like in the pack, without its role prefix and without the note that closes the list. */
function carried(content) {
  const section = packOf([{ role: 'assistant', content }]).split(HEADING)[1]
  const end = section.lastIndexOf(FOOTER)
  const row = end < 0 ? section : section.slice(0, end)
  assert.ok(row.startsWith('- [assistant]: '))
  return { body: row.slice('- [assistant]: '.length), announced: end >= 0 }
}

/** Split a clipped message at its note and check every number in the note against the text that was delivered. */
function assertHonestClip(content, label) {
  const { body, announced } = carried(content)
  const gap = GAP.exec(body)
  assert.ok(gap, `${label}: the row says that its middle was left out`)
  assert.ok(announced, `${label}: the list note names the tools that return the original`)
  const head = body.slice(0, gap.index)
  const tail = body.slice(gap.index + gap[0].length)
  assert.ok(body.length <= LIMIT, `${label}: ${body.length} chars, note included`)
  assert.ok(content.startsWith(head) && content.endsWith(tail), `${label}: both ends are verbatim`)
  assert.equal(Number(gap[2]), content.length, `${label}: original length`)
  assert.equal(Number(gap[1]), content.length - head.length - tail.length, `${label}: omitted length`)
  return { body, head, tail }
}

test('#416 长消息的末句「待你拍板：选 A」和开头都带进新会话', () => {
  const opening = '方案对比已完成。'
  const ask = '待你拍板：选 A'
  for (const size of [301, 900, 20_000]) {
    const content = opening + numbered(size - opening.length - ask.length) + ask
    assert.equal(content.length, size)
    const { body } = assertHonestClip(content, `${size} 字`)
    assert.ok(body.startsWith(opening), `${size} 字: 开头`)
    assert.ok(body.endsWith(ask), `${size} 字: 末句`)
  }
})

test('#416 开头约 1/3、结尾约 2/3，连同省略说明不超过 300 字，标注的数字与实际一致', () => {
  assert.equal(CARRY_PACK_MESSAGE_CHARS, LIMIT, 'the budget itself is unchanged')
  const text = numbered(301)
  assert.equal(carried(text).body, `${text.slice(0, 89)}…（中间省略 32 字，原文 301 字，可用工具查原文）…${text.slice(-180)}`)

  // Around 1000 and 10000 the omitted count can have one digit fewer than the total, which changes the note's length.
  const sizes = [301, 302, 998, 999, 1000, 1001, 1266, 1267, 1268, 1300, 9999, 10_000, 10_265, 10_300, 123_456]
  for (const size of sizes) {
    const { body, head, tail } = assertHonestClip(numbered(size), `${size} 字`)
    assert.ok(body.length >= LIMIT - 1, `${size} 字: the budget is used (${body.length})`)
    const share = head.length / (head.length + tail.length)
    assert.ok(Math.abs(share - 1 / 3) < 0.01, `${size} 字: head share ${share.toFixed(3)}`)
  }
})

test('#416 切点不落在 emoji 或组合字符中间', () => {
  const clusters = { 'emoji': '😀', '肤色': '👍🏽', '家庭': '👩‍👩‍👧‍👦', '国旗': '🇨🇳', '组合音标': 'e\u0301', '换行': '\r\n' }
  for (const [name, cluster] of Object.entries(clusters)) {
    // Shifting by one char at a time puts both cuts at every position inside the cluster.
    for (let shift = 0; shift <= cluster.length; shift += 1) {
      const lead = 'a'.repeat(shift)
      const label = `${name} 偏移 ${shift}`
      const { body, head, tail } = assertHonestClip(lead + cluster.repeat(400), label)
      assert.ok(body.isWellFormed(), `${label}: no lone surrogate`)
      assert.equal(head, lead + cluster.repeat((head.length - shift) / cluster.length), `${label}: head ends on a whole character`)
      assert.equal(tail, cluster.repeat(tail.length / cluster.length), `${label}: tail starts on a whole character`)
      assert.ok(body.length > LIMIT - 2 * cluster.length - 1, `${label}: at most one character is given up at each cut`)
    }
  }
})

test('#416 不超过 300 字的消息原样带入，不加任何说明', () => {
  for (const content of ['', '好', '第一行\n第二行', numbered(299), numbered(300), `${numbered(298)}😀`]) {
    assert.deepEqual(carried(content), { body: content, announced: false }, `${content.length} 字`)
  }
})

test('#416 多条长消息各自计算预算，全局 clampText 仍只保留开头', () => {
  const messages = Array.from({ length: 6 }, (_, i) => ({ role: 'user', content: `${numbered(500 + i * 700)}结论${i}` }))
  const lines = packOf(messages).split(HEADING)[1].split('\n')
  assert.equal(lines.length, 7)
  for (const [i, { content }] of messages.entries()) {
    const body = lines[i].slice('- [user]: '.length)
    assert.ok(body.length <= LIMIT && body.endsWith(`结论${i}`), `第 ${i + 1} 条`)
    assert.equal(Number(GAP.exec(body)[2]), content.length)
  }
  assert.ok(lines[6].startsWith('- （以上有 6 条超过 300 字已截断。'))
  assert.equal(clampText(numbered(301), LIMIT), `${numbered(301).slice(0, 299)}…`)
})
