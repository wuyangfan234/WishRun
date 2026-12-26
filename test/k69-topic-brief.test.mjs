// @tier integration @area topics
// #69 话题简报显示限高：默认折叠一行摘要 + 展开限高内部滚动 + 单字段截断可展开。
// 纯函数直测 frontend/src/lib/topic-brief.js；截断结果用前端同一个 parseBlocks 回解析，证明 Markdown 结构不被切坏。
// 渲染几何（折叠一行、限高内部滚动、滚到底不带动外层）由 evidence/k69/render-probe.py 守护。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createCoreEngine } from '../src/core/index.mjs'
import { tempDir } from './helpers/temp-dir.mjs'
import { parseBlocks } from '../frontend/src/lib/markdown.js'
import {
  BRIEF_EXPANDED_KEY,
  BRIEF_FIELD_LIMIT,
  briefRows,
  briefStartsExpanded,
  charCount,
  pickBriefSummary,
  plainSummaryText,
  readBriefExpanded,
  truncateBriefField,
  writeBriefExpanded,
} from '../frontend/src/lib/topic-brief.js'

const memStorage = () => {
  const m = new Map()
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), map: m }
}

test('#69 摘要行优先级：待决策 > 阻塞 > 进展 > 目标', () => {
  const full = { goal: 'G', progress: 'P', next: 'N', waitingOnYou: 'W', blocked: 'B' }
  assert.equal(pickBriefSummary(full).key, 'waitingOnYou')
  assert.equal(pickBriefSummary({ ...full, waitingOnYou: '' }).key, 'blocked')
  assert.equal(pickBriefSummary({ ...full, waitingOnYou: '', blocked: '  ' }).key, 'progress')
  assert.equal(pickBriefSummary({ goal: 'G', next: 'N' }).key, 'goal')
  assert.equal(pickBriefSummary({ next: 'N' }).key, 'next')
  assert.equal(pickBriefSummary({}), null)
  assert.equal(pickBriefSummary({ waitingOnYou: 'W' }).label, '待决策')
})

test('#69 摘要行是去掉 Markdown 语法的单行纯文本', () => {
  const s = plainSummaryText('## 标题\n- **加粗** 与 `scope_id`\n```js\nconst a = 1\n```\n[链接](https://x.y) ![](a.png)')
  assert.ok(!s.includes('\n'))
  assert.ok(!/[`*#]/.test(s), s)
  assert.ok(s.includes('scope_id'), 'identifier underscores are kept')
  assert.ok(s.includes('链接') && !s.includes('https://x.y'))
  assert.ok(charCount(plainSummaryText('字'.repeat(2000))) <= 201)
})

test('#69 默认折叠；有 waitingOnYou 时默认展开且优先于持久化值', () => {
  assert.equal(briefStartsExpanded({}), false, 'default is folded')
  assert.equal(briefStartsExpanded({ stored: false }), false)
  assert.equal(briefStartsExpanded({ stored: true }), true, 'stored choice applies')
  assert.equal(briefStartsExpanded({ waitingOnYou: '请拍板', stored: false }), true, 'decision wins over stored fold')
  assert.equal(briefStartsExpanded({ waitingOnYou: '   ', stored: false }), false, 'blank decision does not count')

  const st = memStorage()
  assert.equal(readBriefExpanded(st), false, 'nothing stored → folded')
  writeBriefExpanded(true, st)
  assert.equal(st.map.get(BRIEF_EXPANDED_KEY), '1')
  assert.equal(readBriefExpanded(st), true)
  writeBriefExpanded(false, st)
  assert.equal(readBriefExpanded(st), false)
  const broken = { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') } }
  assert.equal(readBriefExpanded(broken), false)
  assert.equal(writeBriefExpanded(true, broken), true)
})

test('#69 字段顺序：待决策与阻塞排在最前，不被长进展挤到滚动区底部', () => {
  const rows = briefRows({ goal: 'G', progress: 'P'.repeat(2000), next: 'N', waitingOnYou: 'W', blocked: 'B' })
  assert.deepEqual(rows.map(r => r.key), ['waitingOnYou', 'blocked', 'goal', 'progress', 'next'])
})

test('#69 单字段超 240 字截断，展开后是全文；240 字以内不截', () => {
  const short = '短'.repeat(BRIEF_FIELD_LIMIT)
  assert.deepEqual(truncateBriefField(short), { truncated: false, head: short, total: 240 })

  const long = '进展'.repeat(1000) // 2000 chars, one paragraph
  const cut = truncateBriefField(long)
  assert.equal(cut.truncated, true)
  assert.equal(cut.total, 2000)
  assert.ok(charCount(cut.head) <= BRIEF_FIELD_LIMIT + 1, `head ${charCount(cut.head)}`)
  assert.ok(cut.head.endsWith('…'))
  assert.ok(long.startsWith(cut.head.slice(0, -1)), 'head is a prefix of the full text')
})

test('#69 截断不切开行内代码 / 加粗 / 链接', () => {
  const t = `${'a'.repeat(230)} \`some_code_here\` more ${'b'.repeat(50)}`
  const head = truncateBriefField(t).head
  assert.equal((head.match(/`/g) || []).length % 2, 0, head.slice(-40))
  const b = `${'a'.repeat(232)} **加粗的一段话** ${'b'.repeat(50)}`
  assert.equal(truncateBriefField(b).head.split('**').length % 2, 1)
  const l = `${'a'.repeat(230)} [一个链接](https://example.com/very/long/path) ${'b'.repeat(50)}`
  const lh = truncateBriefField(l).head
  assert.ok(!/\[[^\]]*\]?\([^)]*$/.test(lh) && !/\[[^\]]*$/.test(lh), lh.slice(-30))
})

const blockShape = b => b.type

test('#69 含代码块的字段按段落切：截断后仍是闭合代码块，块序列是全文的前缀', () => {
  const code = Array.from({ length: 40 }, (_, i) => `  const line${i} = compute(${i}) // 第 ${i} 行`).join('\n')
  const text = `第一段说明，交代上下文。\n\n\`\`\`js\n${code}\n\`\`\`\n\n最后一段总结。`
  const cut = truncateBriefField(text)
  assert.equal(cut.truncated, true)
  const headBlocks = parseBlocks(cut.head)
  const fullBlocks = parseBlocks(text)
  assert.deepEqual(headBlocks.map(blockShape), fullBlocks.slice(0, headBlocks.length).map(blockShape))
  assert.equal(headBlocks[1].type, 'code')
  assert.equal(headBlocks[1].lang, 'js')
  assert.equal((cut.head.match(/^```/gm) || []).length % 2, 0, 'fences balanced')
  assert.ok(!headBlocks.some(b => b.type === 'p' && b.text.includes('```')), 'no stray fence in prose')
  // every kept code line is a whole source line
  for (const line of headBlocks[1].code.split('\n')) {
    if (line !== '…') assert.ok(code.split('\n').includes(line), `partial line: ${line}`)
  }
})

test('#69 只有一个超长代码块时也按整行切并补闭合围栏', () => {
  const code = Array.from({ length: 60 }, (_, i) => `echo ${i}`).join('\n')
  const cut = truncateBriefField(`\`\`\`sh\n${code}\n\`\`\``)
  const blocks = parseBlocks(cut.head)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'code')
  assert.ok(blocks[0].code.split('\n').length < 60)
})

test('#69 含列表的字段按条目切，不产生半截条目或把列表并成段落', () => {
  const items = Array.from({ length: 20 }, (_, i) => `- 第 ${i + 1} 项：完成了一个具体的子任务并附带说明`).join('\n')
  const text = `本周进展：\n${items}`
  const cut = truncateBriefField(text)
  assert.equal(cut.truncated, true)
  const headBlocks = parseBlocks(cut.head)
  const fullBlocks = parseBlocks(text)
  assert.deepEqual(headBlocks.map(blockShape), fullBlocks.slice(0, headBlocks.length).map(blockShape))
  const ul = headBlocks.find(b => b.type === 'ul')
  assert.ok(ul && ul.items.length >= 1 && ul.items.length < 20)
  const fullItems = fullBlocks.find(b => b.type === 'ul').items.map(it => it.text)
  for (const it of ul.items) assert.ok(fullItems.includes(it.text), `partial item: ${it.text}`)
  // ordered list too
  const ol = Array.from({ length: 20 }, (_, i) => `${i + 1}. 有序条目 ${i + 1} 的一段较长描述文字`).join('\n')
  const olBlocks = parseBlocks(truncateBriefField(ol).head)
  assert.equal(olBlocks.length, 1)
  assert.equal(olBlocks[0].type, 'ol')
})

test('#69 前端接线：WorkbenchView 用同一状态驱动 /brief、按钮与摘要行，保留 btn-toggle-brief 与 ic-brief-dot', () => {
  const wb = readFileSync(new URL('../frontend/src/components/WorkbenchView.jsx', import.meta.url), 'utf8')
  assert.match(wb, /data-testid="btn-toggle-brief"/)
  assert.match(wb, /className="ic-brief-dot"/)
  assert.match(wb, /trimmed === '\/brief'[\s\S]{0,80}toggleBrief\(\)/)
  assert.equal((wb.match(/onClick=\{toggleBrief\}/g) || []).length, 2, 'header button + summary row')
  assert.doesNotMatch(wb, /useState\(true\)\s*\n?\s*const \[input/, 'brief no longer defaults to expanded')
  const css = readFileSync(new URL('../frontend/src/styles/app.css', import.meta.url), 'utf8')
  const card = /\.ic-brief-card \{([^}]*)\}/.exec(css)[1]
  assert.match(card, /max\(160px, min\(32vh, 320px\)\)/)
  const body = /\.ic-brief-body \{([^}]*)\}/.exec(css)[1]
  assert.match(body, /overflow-y: auto/)
  assert.match(body, /overscroll-behavior: contain/)
  const thumb = /\.ic-brief-body::-webkit-scrollbar-thumb \{([^}]*)\}/.exec(css)[1]
  assert.match(thumb, /background: var\(--text-muted\)/, 'scrollbar thumb uses a token')
  assert.match(css, /@supports not selector\(::-webkit-scrollbar\) \{\s*\.ic-brief-body \{[^}]*scrollbar-color: var\(--text-muted\) transparent/)
  const block = css.slice(css.indexOf('/* #69'), css.indexOf('.ic-waiting-card {'))
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, 'no hard-coded hex in #69 block')
})

test('#69 MCP 工具数（总计 53）', t => {
  const { root, defer } = tempDir(t, 'ic-k69-')
  const engine = createCoreEngine({ dataDir: root })
  defer(() => engine.dispose())
  assert.equal(engine.tools.size, 53)
})
