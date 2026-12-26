// @tier integration @area topics
// #440 总管规则热更新按分区补发：签名为每个分区各存一个哈希，哈希取自通知里实际显示的文本；会话带着上次的签名时只补发
// 变化的分区，旧格式签名仍收到全文。最后一条测试走真实引擎，其余直接调用提示词函数。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import {
  CHIEF_HIGHLIGHT_RULES, CHIEF_RULES_VERSION, CHIEF_VISUAL_BLOCK_RULES, VISUAL_DECISION_RULES_HEADING,
  buildChiefInstructions, buildChiefRulesUpdateNotice, computeChiefInstructionsKey,
} from '../src/core/prompts.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const PARTS = ['context', 'visualBlocks', 'highlight', 'dispatch', 'completion', 'visualDecision', 'agents', 'soul', 'charter']
// 每个分区在通知正文里的起始文字，用来判断正文带了哪些分区。
const OPENING = {
  context: '\n身份名称：',
  visualBlocks: '\n## 会话可视块（`wishrun-visual`）\n',
  highlight: '\n## 重点高亮（`==短语==`）\n',
  dispatch: '\n### 调度与并发硬护栏\n',
  completion: '\n## 收口即沉淀（硬性）\n',
  visualDecision: `\n${VISUAL_DECISION_RULES_HEADING}\n`,
  agents: '\n### 最新派工名单（替代旧名单，未列出的 Agent 不可派工）\n',
  soul: '\n### 核心灵魂（SOUL）\n',
  charter: '\n### 工作台章程\n',
}
const OFF_NOTICE = /\n会话可视块已关闭：之后的回复不要再写 `wishrun-visual` 代码块/
const agent = (id, patch = {}) => ({ id, name: `${id} 名`, role: 'builder', roleLabel: '开发执行', description: '职责', harness: 'hermes-acp', authMode: 'native', model: 'm-1', ...patch })
const projA = { id: 'proj-a', name: 'a', displayName: '甲项目', mode: 'repo', ownerAgentId: 'owner-a', reviewerAgentId: 'rev-1' }
const projB = { id: 'proj-b', name: 'b', displayName: '乙项目', mode: 'repo', ownerAgentId: 'owner-a' }
const BASE = {
  chief: { id: 'chief-1', name: '大总管', role: 'chief', systemPrompt: `${'灵魂正文。'.repeat(300)}【灵魂尾A】` },
  settings: { maxConcurrentBuilds: 4, chiefReplyMaxChars: 1200, charter: `${'章程正文。'.repeat(200)}【章程尾A】` },
  project: projA,
  projects: [projA, projB],
  agents: [agent('chief-1', { role: 'chief' }), agent('owner-a'), agent('rev-1', { role: 'reviewer' })],
  topic: { id: 'topic-1', number: 1, title: '话题', autopilot: false },
}
const withAgent = (id, patch) => ({ ...BASE, agents: BASE.agents.map(a => (a.id === id ? { ...a, ...patch } : a)) })
const withSettings = patch => ({ ...BASE, settings: { ...BASE.settings, ...patch } })
const withSoul = systemPrompt => ({ ...BASE, chief: { ...BASE.chief, systemPrompt } })
const withTopic = patch => ({ ...BASE, topic: { ...BASE.topic, ...patch } })

const key = computeChiefInstructionsKey
const hashesOf = value => new Map(value.split(':').at(-1).split(',').map(pair => pair.split('=')))
const changedParts = (from, to) => PARTS.filter(part => hashesOf(key(from)).get(part) !== hashesOf(key(to)).get(part))
const update = (from, to) => buildChiefRulesUpdateNotice({ ...to, previousKey: key(from) })
const partsIn = notice => PARTS.filter(part => notice.includes(OPENING[part]) || (part === 'visualBlocks' && OFF_NOTICE.test(notice)))
/** 签名的变化与正文带的分区一致，且正好是 `parts`；返回增量通知。 */
function assertOnly(from, to, parts, label = parts.join()) {
  assert.deepEqual(changedParts(from, to), parts, `${label}：签名`)
  const notice = update(from, to)
  assert.deepEqual(partsIn(notice), parts, `${label}：正文`)
  return notice
}
/** 全文通知里某个分区的正文：从标题到下一个分区之前。 */
function sectionOf(notice, part) {
  const start = notice.indexOf(OPENING[part])
  const ends = PARTS.map(p => notice.indexOf(OPENING[p])).filter(i => i > start)
  return notice.slice(start, ends.length ? Math.min(...ends) : undefined)
}

test('k440 只改 Agent 模型：只补发派工名单，头部写明未列出的分区继续有效', () => {
  const next = withAgent('owner-a', { model: 'm-2' })
  const notice = assertOnly(BASE, next, ['agents'])
  const [head, names] = notice.split('\n')
  assert.equal(head, `[WishRun 灵魂与规则热更新·增量分区 | ${CHIEF_RULES_VERSION}] 以下分区替换此前同名分区，未列出的分区沿用此前已收到内容继续有效；系统硬护栏高于历史措辞与旧记忆。业务取舍优先级低于用户本轮直接提出的要求。`)
  assert.equal(names, '本次更新：派工名单。')
  assert.equal(notice, `${head}\n${names}${sectionOf(buildChiefRulesUpdateNotice(next), 'agents')}`, '分区正文与全文通知里的一致')
  assert.match(notice, /owner-a.*model=m-2/)
  assert.ok(!notice.includes(CHIEF_VISUAL_BLOCK_RULES) && !notice.includes(CHIEF_HIGHLIGHT_RULES))
  assert.doesNotMatch(notice, /save_document|项目专属 Agent 强绑定|灵魂正文|章程正文/)
  assert.ok(notice.length * 5 < buildChiefRulesUpdateNotice(next).length, `${notice.length} 字`)
  // 自动唤醒的回合没有用户发言，措辞随回合变化，但不算规则变化。
  assert.match(buildChiefRulesUpdateNotice({ ...next, personTurn: false, previousKey: key(BASE) }), /业务取舍优先级低于项目负责人（owner）的直接要求/)
})

test('k440 看不到的变化不改签名：职责第 73 字之后、列表顺序、话题 id 与编号、总管自己的模型', () => {
  const visible = '职'.repeat(72)
  const long = tail => withAgent('owner-a', { description: `${visible}${tail}` })
  // 恰好 72 字时不带省略号，超出后才带，所以对比的两份都要超出。
  assert.equal(key(long('甲乙')), key(long('丙丁戊')))
  assert.equal(buildChiefRulesUpdateNotice(long('甲乙')), buildChiefRulesUpdateNotice(long('丙丁戊')), '显示的文本本来就相同')
  assert.deepEqual(changedParts(long('甲乙'), withAgent('owner-a', { description: `变${visible}甲` })), ['agents'])

  const unbound = { ...BASE, project: null }
  for (const [label, from, to] of [
    ['Agent 顺序', BASE, { ...BASE, agents: [...BASE.agents].reverse() }],
    ['项目顺序（已归属）', BASE, { ...BASE, projects: [projB, projA] }],
    ['项目顺序（未归属）', unbound, { ...unbound, projects: [projB, projA] }],
    ['话题 id、编号与标题', unbound, { ...unbound, topic: { id: 'topic-2', number: 2, title: '另一个', autopilot: false } }],
    ['总管自己的模型', BASE, withAgent('chief-1', { model: 'm-9' })],
    ['时间戳', BASE, withAgent('owner-a', { updatedAt: 5 })],
  ]) assert.equal(key(from), key(to), label)
})

test('k440 灵魂或章程只改尾部：补发该分区全文；清空时明说作废', () => {
  for (const [part, next, tail] of [
    ['soul', withSoul(BASE.chief.systemPrompt.replace('尾A', '尾B')), '【灵魂尾B】'],
    ['charter', withSettings({ charter: BASE.settings.charter.replace('尾A', '尾B') }), '【章程尾B】'],
  ]) {
    const notice = assertOnly(BASE, next, [part])
    const section = sectionOf(buildChiefRulesUpdateNotice(next), part)
    assert.ok(section.endsWith(tail) && section.length > 1000, part)
    assert.ok(notice.endsWith(section), `${part}：与全文通知的该分区一致`)
  }
  for (const [label, next] of [['核心灵魂（SOUL）', withSoul('')], ['工作台章程', withSettings({ charter: '' })]]) {
    const notice = update(BASE, next)
    assert.equal(notice.split('\n')[1], `本次更新：${label}（已清空，此前内容作废）。`)
    assert.deepEqual(partsIn(notice), [], '没有正文，也不带别的分区')
  }
})

test('k440 没有可比的签名时返回全文：不传、空串、旧版 24 位签名、其他规则版本、与当前相同', () => {
  const full = buildChiefRulesUpdateNotice(BASE)
  assert.ok(full.startsWith(`[WishRun 灵魂与规则热更新 | ${CHIEF_RULES_VERSION}]\n身份名称：大总管。 当前话题 AUTO 自动唤醒=关闭。以下更新立即生效，`))
  assert.deepEqual(partsIn(full), PARTS)
  const order = PARTS.map(part => full.indexOf(OPENING[part]))
  assert.deepEqual(order, [...order].sort((a, b) => a - b), '分区顺序')
  const otherVersion = key(withSoul('旧')).replace(CHIEF_RULES_VERSION, 'v6-old')
  for (const previousKey of [undefined, null, '', '0'.repeat(24), otherVersion, key(BASE)]) {
    assert.equal(buildChiefRulesUpdateNotice({ ...BASE, previousKey }), full, String(previousKey))
  }
  // 签名字符串不同，但每个分区都一样：没有可发的内容。
  const reordered = key(BASE).replace(/[^:]+$/, list => list.split(',').reverse().join(','))
  assert.notEqual(reordered, key(BASE))
  assert.equal(buildChiefRulesUpdateNotice({ ...BASE, previousKey: reordered }), '')
})

test('k440 可视块开关只补发对应文本；高亮等固定规则改版时各自独立识别', () => {
  const off = withSettings({ chiefVisualBlocksEnabled: false })
  const turnedOff = assertOnly(BASE, off, ['visualBlocks'], '开→关')
  assert.match(turnedOff, OFF_NOTICE)
  assert.ok(!turnedOff.includes(CHIEF_VISUAL_BLOCK_RULES))
  const turnedOn = assertOnly(off, BASE, ['visualBlocks'], '关→开')
  assert.ok(turnedOn.endsWith(`\n${CHIEF_VISUAL_BLOCK_RULES}`))
  assert.doesNotMatch(turnedOn, OFF_NOTICE)
  assertOnly(off, { ...off, agents: withAgent('owner-a', { model: 'm-2' }).agents }, ['agents'], '关闭后的其他变化不重发停用说明')

  // 规则正文是常量，用上次签名里的旧哈希模拟改版。
  const staleKey = part => key(BASE).replace(`${part}=${hashesOf(key(BASE)).get(part)}`, `${part}=${'0'.repeat(12)}`)
  for (const part of PARTS) {
    const previousKey = staleKey(part)
    assert.deepEqual(partsIn(buildChiefRulesUpdateNotice({ ...BASE, previousKey })), [part], part)
  }
  assert.ok(buildChiefRulesUpdateNotice({ ...BASE, previousKey: staleKey('highlight') }).endsWith(`本次更新：重点高亮。\n${CHIEF_HIGHLIGHT_RULES}`))
})

test('k440 话题归属、AUTO 与并发上限：context 整块替换并声明旧归属作废，不留旧的项目块', () => {
  const unbound = { ...BASE, project: null }
  const toUnbound = assertOnly(BASE, unbound, ['context'], '改为独立')
  assert.match(toUnbound, /此前的绑定项目、项目映射和归属分诊一律作废，以本次为准/)
  assert.match(toUnbound, /\n### 项目与专属主程映射（全局并发上限=4）\n[\s\S]*\n### 新话题归属三态分诊[^\n]*topic_id=topic-1/)
  assert.doesNotMatch(toUnbound, /### 当前绑定项目/)
  const toBound = assertOnly(unbound, BASE, ['context'], '归属到项目')
  assert.match(toBound, /\n### 当前绑定项目（最新）\n- ID: proj-a /)
  assert.doesNotMatch(toBound, /### 项目与专属主程映射|### 新话题归属三态分诊/)

  assert.match(assertOnly(BASE, withTopic({ autopilot: true }), ['context'], 'AUTO'), /\n身份名称：大总管。 当前话题 AUTO 自动唤醒=开启。\n/)
  assert.match(assertOnly(BASE, withSettings({ chiefReplyMaxChars: 2000 }), ['context'], '回复字数'), /本条回复 ≤ 2000 字/)
  const concurrency = assertOnly(BASE, withSettings({ maxConcurrentBuilds: 6 }), ['context', 'dispatch'], '并发上限')
  assert.match(concurrency, /全局构建并发上限=6/)
  assert.match(concurrency, /受全局并发上限 6 约束/)
  assert.doesNotMatch(concurrency, /并发上限[= ]4/)
})

test('k440 未归属话题超过 20 个项目：只有列出的项目变化才改 context，未列出的只体现在专属主程名单里', () => {
  const projects = Array.from({ length: 23 }, (_, i) => ({ id: `proj-${String(i + 1).padStart(2, '0')}`, name: `r${i + 1}`, mode: 'repo' }))
  const many = { ...BASE, project: null, projects }
  const edit = (index, patch) => ({ ...many, projects: projects.map((p, i) => (i === index ? { ...p, ...patch } : p)) })
  assertOnly(many, edit(3, { reviewerAgentId: 'rev-1' }), ['context'], '列出的项目')
  assert.equal(key(many), key(edit(21, { reviewerAgentId: 'rev-1' })), '未列出的项目')
  assertOnly(many, edit(21, { ownerAgentId: 'owner-a' }), ['agents'], '未列出的项目换主程')
})

test('k440 首轮指令：话题行排在 Agent 名单之后，同项目不同话题共用名单之前的前缀', () => {
  const first = buildChiefInstructions(BASE)
  const lines = first.split('\n')
  const at = start => { const i = lines.findIndex(line => line.startsWith(start)); assert.ok(i >= 0, start); return i }
  assert.ok(at('## 当前绑定项目') < at('## 可用 Agent'))
  assert.ok(at('## 当前话题: T-01 话题 (topic-1)') > at('- rev-1 '))
  const other = buildChiefInstructions(withTopic({ id: 'topic-2', number: 2, title: '另一个' }))
  let shared = 0
  while (first[shared] === other[shared]) shared += 1
  assert.ok(first.slice(0, shared).includes('\n- rev-1 ') && first.slice(0, shared).endsWith('\n## 当前话题: T-0'))
  const todos = [{ id: 'td-1', number: 1, phase: 'building', title: '卡' }]
  assert.match(buildChiefInstructions({ ...BASE, activeTodos: todos }), /## 当前话题: [^\n]*\n\n## 活跃任务卡/)
})

test('k440 真实引擎：同一会话只补发变化的分区，看不到的变化不发，旧签名收到一次全文', async t => {
  const { root, defer } = tempDir(t, 'ic-k440-')
  const sessions = new Map()
  const prompts = []
  const runtime = {
    createSession({ agent: engineName = 'hermes' } = {}) {
      const id = `sess-k440-${sessions.size + 1}`
      sessions.set(id, { id, agent: engineName, messages: [] })
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig() {},
    run(sessionId, prompt) {
      prompts.push({ sessionId, prompt: String(prompt) })
      return { run_id: `run-k440-${prompts.length}` }
    },
    isRunning: () => false,
    async stop() { return { ok: true } },
    messages: id => ({ messages: sessions.get(id)?.messages || [] }),
    listSessions: () => [...sessions.values()],
  }
  const quiet = { info() {}, warn() {}, error() {}, debug() {} }
  const engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters: new Map(), defaultHarness: 'hermes-acp', log: quiet })
  defer(() => engine.dispose?.())
  const { db } = engine
  const { topic } = await engine.dispatchRpc('create-topic', { title: 'k440' })
  const turn = async content => {
    await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content })
    const { sessionId, prompt } = prompts.at(-1)
    assert.ok(prompt.includes(content))
    sessions.get(sessionId).messages = [{ role: 'user', content }, { role: 'assistant', content: '好。' }]
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId, runId: `run-k440-${prompts.length}` } })
    return { sessionId, prompt }
  }
  const editBuilder = patch => db.saveAgent({ ...db.getAgent('agent-builder'), ...patch })
  editBuilder({ description: `${'职'.repeat(80)}甲` })

  const first = await turn('第一问')
  assert.ok(first.prompt.includes(CHIEF_VISUAL_BLOCK_RULES), '首轮带全部规则')
  const stored = db.getTopic(topic.id).instructionsKey
  assert.deepEqual([...hashesOf(stored).keys()], PARTS)
  assert.ok(stored.length < 300, `签名 ${stored.length} 字`)

  editBuilder({ description: `${'职'.repeat(80)}乙` })
  const unseen = await turn('第二问')
  assert.equal(unseen.sessionId, first.sessionId, '同一会话')
  assert.ok(unseen.prompt.startsWith('第二问'), '没有任何补发内容')

  const [primary, ...rest] = db.getAgent('agent-builder').modelConfigs
  editBuilder({ modelConfigs: [{ ...primary, model: 'k440-model' }, ...rest] })
  const model = await turn('第三问')
  assert.match(model.prompt, /^\[WishRun 灵魂与规则热更新·增量分区 \|/)
  assert.deepEqual(partsIn(model.prompt), ['agents'])
  assert.match(model.prompt, /agent-builder.*model=k440-model/)
  assert.ok((await turn('第四问')).prompt.startsWith('第四问'), '已收到的变化不重发')

  db.updateTopic(topic.id, { instructionsKey: '0'.repeat(24) })
  const legacy = await turn('第五问')
  assert.equal(legacy.sessionId, first.sessionId)
  assert.ok(legacy.prompt.startsWith(`[WishRun 灵魂与规则热更新 | ${CHIEF_RULES_VERSION}]\n`))
  for (const part of ['context', 'visualBlocks', 'highlight', 'dispatch', 'completion', 'visualDecision', 'agents']) assert.ok(legacy.prompt.includes(OPENING[part]), part)

  // 签名不同但分区都没变：不发空通知，也不留空行；签名随本轮更新为当前格式。
  const current = db.getTopic(topic.id).instructionsKey
  db.updateTopic(topic.id, { instructionsKey: `${current},retired=000000000000` })
  assert.ok((await turn('第六问')).prompt.startsWith('第六问'))
  assert.equal(db.getTopic(topic.id).instructionsKey, current)
})
