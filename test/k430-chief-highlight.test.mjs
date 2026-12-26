// @tier unit @area topics
// #430 总管重点高亮：规则只进总管的首轮指令、热更新通知和规则签名，不随可视块开关变化，不进主程与审查提示词；
// 回复通知的摘要不露出 `==`。解析与渲染见 test/markdown-nested-inline-and-fences.test.mjs，真渲染见 k430-chief-highlight-render。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  CHIEF_HIGHLIGHT_RULES, CHIEF_VISUAL_BLOCK_RULES, buildChiefInstructions, buildChiefRulesUpdateNotice, buildFollowUpPrompt,
  buildReplyDisciplineSection, buildReviewPrompt, buildWorkerPrompt, computeChiefInstructionsKey,
} from '../src/core/prompts.mjs'
import { parseInlineTokens } from '../frontend/src/lib/markdown.js'
import { collectCompletionEvents } from '../frontend/src/lib/notifications.js'
import { PALETTES } from '../frontend/src/lib/theme.js'
import { effectiveTokens, parseTokens } from './helpers/k49-palette-contrast.mjs'

const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
const INPUT = {
  chief: { id: 'chief-a', name: '总管', systemPrompt: '灵魂' },
  project: { id: 'proj-a', name: '示例项目', mode: 'repo', defaultBranch: 'main', testCommand: 'npm test' },
  projects: [{ id: 'proj-a', name: '示例项目', mode: 'repo' }],
  topic: { id: 'topic-a', number: 1, title: '话题', autopilot: true },
  agents: [{ id: 'chief-a', name: '总管', role: 'chief' }, { id: 'agent-a', name: '主程', role: 'worker', harness: 'hermes-acp', authMode: 'native' }],
}
const withBlocks = on => ({ ...INPUT, settings: { chiefReplyMaxChars: 1500, charter: '章程', chiefVisualBlocksEnabled: on } })
const count = (text, part) => text.split(part).length - 1

test('k430 规则：不超过 400 字，写明用途、数量与长度上限、边界，并保留 ask_user', () => {
  assert.ok([...CHIEF_HIGHLIGHT_RULES].length <= 400, String([...CHIEF_HIGHLIGHT_RULES].length))
  for (const part of [/需要用户拍板的动作、选项或取舍点/, /极重要的结论、关键数字或风险/, /每条回复 0～3 处，普通进度汇报和简短问答 0 处/, /单处 ≤20 字/,
    /不划整句、整段、整行列表或大段表格/, /代码块、行内代码和链接标题里不用/, /不能代替提问.*`ask_user`/]) assert.match(CHIEF_HIGHLIGHT_RULES, part)
  // 规则里的示例写在行内代码中，按原样显示；照着写出来的短语会变成高亮。
  assert.ok(!parseInlineTokens(CHIEF_HIGHLIGHT_RULES).some(t => t.type === 'mark'))
  assert.deepEqual(parseInlineTokens('==短语==').map(t => t.type), ['mark'])
})

test('k430 送达：首轮指令与热更新通知各带一次，可视块开或关都在', () => {
  for (const on of [true, false]) {
    const first = buildChiefInstructions(withBlocks(on))
    const before = on ? CHIEF_VISUAL_BLOCK_RULES : buildReplyDisciplineSection(1500)
    assert.equal(count(first, CHIEF_HIGHLIGHT_RULES), 1)
    assert.ok(first.includes(`${before}\n\n${CHIEF_HIGHLIGHT_RULES}\n\n`), `紧跟前一节 on=${on}`)
    assert.equal(count(buildChiefRulesUpdateNotice(withBlocks(on)), CHIEF_HIGHLIGHT_RULES), 1)
  }
})

test('k430 签名与送达同源：高亮规则是独立分区，哈希取自规则原文，不受可视块开关限制', () => {
  const highlight = createHash('sha256').update(CHIEF_HIGHLIGHT_RULES).digest('hex').slice(0, 12)
  for (const on of [true, false]) assert.match(computeChiefInstructionsKey(withBlocks(on)), new RegExp(`,highlight=${highlight},`))
})

test('k430 主程、续跑与审查提示词不带高亮规则', () => {
  const todo = { id: 'td-a', number: 1, title: '任务', spec: '说明', kind: 'code', branchName: 'b', worktreePath: '/srv/wt' }
  const input = { ...withBlocks(true), todo, agent: INPUT.agents[1], reviewer: { id: 'rev-a', name: '审查官', role: 'reviewer' } }
  for (const build of [buildWorkerPrompt, buildFollowUpPrompt, buildReviewPrompt]) {
    const text = build(input)
    assert.ok(text.length > 100, build.name)
    assert.doesNotMatch(text, /重点高亮|==短语==/, build.name)
  }
})

test('k430 总管回复的通知摘要去掉高亮符号，比较式保持原样', () => {
  const body = content => {
    const topic = { id: 't', title: '话题', updatedAt: 1, messages: [] }
    const next = { ...topic, updatedAt: 2, messages: [{ id: 'm1', role: 'assistant', content }] }
    return collectCompletionEvents({ topics: [topic] }, { topics: [next] }).find(e => e.kind === 'chief-done').body
  }
  assert.equal(body('手机导航已合入。==待你拍板：选 A 今晚部署==，==门禁全绿==。'), '手机导航已合入。待你拍板：选 A 今晚部署，门禁全绿。')
  assert.equal(body('门禁 rc==0 且 x==1，== 不成对'), '门禁 rc==0 且 x==1，== 不成对')
})

test('k430 样式：每套配色的明暗底色都取自它自己的强调边框色，文字用正文墨色；app.css 只引用 token', () => {
  const parsed = parseTokens(read('frontend/src/styles/tokens.css'))
  for (const { id } of PALETTES) for (const mode of ['light', 'dark']) {
    const tokens = effectiveTokens(parsed, id, mode)
    assert.match(tokens['mark-bg'], /^color-mix\(in srgb, var\(--accent-border\) \d+%, transparent\)$/, `${id} ${mode}`)
    assert.equal(tokens['mark-fg'], 'var(--text-primary)', `${id} ${mode}`)
  }
  const css = read('frontend/src/styles/app.css')
  const rule = css.match(/\n\.ic-md-mark \{([^}]*)\}/)?.[1] || ''
  assert.match(rule, /background-color: var\(--mark-bg\);\n\s+color: var\(--mark-fg\);/)
  assert.doesNotMatch(rule, /font-weight|line-height|border:|box-shadow/)
  assert.ok(css.indexOf('.ic-md-mark') < css.indexOf('#81 Mobile touch targets'))
})
