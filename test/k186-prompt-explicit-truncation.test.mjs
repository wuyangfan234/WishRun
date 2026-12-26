// @tier integration @area topics
// #186 提示词「少限制多赋能」显然档（#185 报告 4.3 / 4.4）。
// 上限数值一个没动；变的是：被上限挡在外面的内容，提示词里要说出来——省了多少、用哪个工具或命令看全量。
// 改前：项目映射只列前 20、活跃卡前 12、携带包 10 张卡 + 最近 6 条各 300 字、审查变更摘要 8000 字，超出的部分
// 不留痕迹或只留一个「…」；总管 SOUL / 章程库里能存 20000 字，送达与规则签名却只看前 4000 字，
// 4000 字之后的修改既到不了新会话，也触发不了现存会话的规则热更新。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createOrchestrator } from '../src/core/orchestrator.mjs'
import {
  CARRY_PACK_MESSAGE_CHARS,
  CARRY_PACK_MESSAGE_LIMIT,
  CARRY_PACK_TODO_LIMIT,
  CHIEF_ACTIVE_TODO_LIMIT,
  CHIEF_PROJECT_MAP_LIMIT,
  MAX_CHARTER_CHARS,
  MAX_SYSTEM_PROMPT_CHARS,
  REVIEW_DIFF_SUMMARY_CHARS,
  buildChiefCarryPack,
  buildChiefInstructions,
  buildChiefRulesUpdateNotice,
  buildReviewPrompt,
  computeChiefInstructionsKey,
} from '../src/core/index.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const filler = (n, word = '背景说明') => { let s = ''; while (s.length < n) s += `${word}；`; return s.slice(0, n) }
const agents = [
  { id: 'agent-chief', name: '大总管', role: 'chief', harness: 'hermes-acp', authMode: 'native' },
  { id: 'owner-a', name: '北辰主程', role: 'builder', roleLabel: '开发执行', description: '北辰台专属主程', harness: 'hermes-acp', authMode: 'native', model: 'm-1' },
  { id: 'rev-1', name: '审查 Agent', role: 'reviewer', harness: 'hermes-acp', authMode: 'native' },
]
const chiefOf = systemPrompt => ({ ...agents[0], systemPrompt })
const mkProjects = n => Array.from({ length: n }, (_, i) => ({
  id: `proj-${String(i + 1).padStart(2, '0')}`, name: `repo-${i + 1}`, displayName: `项目${i + 1}`, mode: 'repo',
  ownerAgentId: i === 0 ? 'owner-a' : '', reviewerAgentId: 'rev-1',
}))
const mkTodos = (n, extra = {}) => Array.from({ length: n }, (_, i) => ({ id: `td-${i + 1}`, number: i + 1, phase: 'building', title: `卡片${i + 1}`, agentId: 'owner-a', ...extra }))
const linesOf = text => String(text).split('\n')
const PROJECT_ROW = /^- proj-\d+ /
const TODO_ROW = /^- #\d+ td-\d+ \[/
const MESSAGE_ROW = /^- \[(user|assistant)\]: /
// Any wording this card uses to announce an omission. A prompt with nothing cut must contain none of it.
const OMISSION = /另有 \d+ [个张].*未列出|未带入|已截断/
const lineAfter = (text, heading) => { const l = linesOf(text); const i = l.indexOf(heading); assert.ok(i >= 0, `has line ${heading}`); return l[i + 1] }

const projectsNote = (omitted, total) => `- （另有 ${omitted} 个项目未列出，共 ${total} 个；需全量请调 \`list_projects\`，返回含各项目的专属主程与审查官绑定）`
const activeNote = (omitted, total) => `- （另有 ${omitted} 张活跃任务卡未列出，共 ${total} 张；需全量请调 \`list_todos\`，hasMore 为 true 时带 cursor 翻页）`
const carryTodosNote = (omitted, total) => `- （另有 ${omitted} 张关联任务卡未列出，共 ${total} 张；需全量请调 \`list_todos\`）`
const gapNote = (omitted, total) => `…（中间省略 ${omitted} 字，原文 ${total} 字，可用工具查原文）…`
const WHERE_ORIGINALS = '需要原文时：话题完整消息用 `get_topic_messages` 翻页读取（hasMore 为 true 时带 before_seq / cursor 翻页），任务卡细节用 `get_todo_detail` / `get_todo_conversation` 核对，长报告用 `list_documents` / `get_document` 读取）'

/** A capped list either shows every row and no note, or `limit` rows followed directly by the one exact note. */
function assertCappedList({ text, rowPattern, total, limit, note, label }) {
  const lines = linesOf(text)
  const rows = lines.filter(l => rowPattern.test(l))
  const notes = lines.filter(l => OMISSION.test(l))
  if (total <= limit) {
    assert.equal(rows.length, total, `${label}: all ${total} rows shown`)
    assert.deepEqual(notes, [], `${label}: nothing was cut, so nothing is announced`)
    return
  }
  assert.equal(rows.length, limit, `${label}: still capped at ${limit} rows`)
  assert.deepEqual(notes, [note(total - limit, total)], `${label}: one note with the exact counts`)
  assert.equal(lines[lines.indexOf(rows.at(-1)) + 1], notes[0], `${label}: the note closes the list it belongs to`)
}

test('#186 上限数值没有变：只加说明，不放宽也不收紧', () => {
  assert.deepEqual(
    [CHIEF_PROJECT_MAP_LIMIT, CHIEF_ACTIVE_TODO_LIMIT, CARRY_PACK_TODO_LIMIT, CARRY_PACK_MESSAGE_LIMIT, CARRY_PACK_MESSAGE_CHARS, REVIEW_DIFF_SUMMARY_CHARS],
    [20, 12, 10, 6, 300, 8000],
  )
  assert.deepEqual([MAX_SYSTEM_PROMPT_CHARS, MAX_CHARTER_CHARS], [20_000, 20_000], 'storage caps the delivery is aligned to')
})

test('#186 项目映射超过 20 个：首轮指令与规则热更新都写明「另有 N 个、共 M 个、用 list_projects」', () => {
  for (const [label, build] of [['首轮指令', buildChiefInstructions], ['热更新通知', buildChiefRulesUpdateNotice]]) {
    for (const total of [1, 19, 20, 21, 23, 60]) {
      const text = build({ chief: agents[0], settings: {}, agents, projects: mkProjects(total) })
      assertCappedList({ text, rowPattern: PROJECT_ROW, total, limit: 20, note: projectsNote, label: `${label} ${total} 个项目` })
      assert.equal(text.includes('- proj-20 '), total >= 20)
      assert.equal(text.includes('- proj-21 '), false, 'the 21st project is still not listed')
    }
    // A topic bound to one project never shows the map, so there is nothing to announce however many projects exist.
    const bound = build({ chief: agents[0], settings: {}, agents, project: mkProjects(1)[0], projects: mkProjects(60) })
    assert.doesNotMatch(bound, OMISSION, `${label}: bound topic`)
  }
})

test('#186 活跃任务卡超过 12 张：写明「另有 N 张、共 M 张、用 list_todos」，已完成与已归档的卡不计入', () => {
  const build = activeTodos => buildChiefInstructions({ chief: agents[0], settings: {}, agents, project: mkProjects(1)[0], activeTodos })
  for (const total of [1, 11, 12, 13, 15, 40]) {
    assertCappedList({ text: build(mkTodos(total)), rowPattern: TODO_ROW, total, limit: 12, note: activeNote, label: `${total} 张活跃卡` })
  }
  // 13 open cards plus cards that are not open: N and M count open cards only.
  const closed = [
    ...mkTodos(5, { phase: 'done' }), ...mkTodos(4, { phase: 'closed' }), ...mkTodos(3, { archived: true }),
  ].map((t, i) => ({ ...t, id: `td-x${i}`, number: 900 + i }))
  const mixed = build([...closed, ...mkTodos(13)])
  assertCappedList({ text: mixed, rowPattern: TODO_ROW, total: 13, limit: 12, note: activeNote, label: '13 张活跃 + 12 张非活跃' })
  assert.doesNotMatch(build([...closed, ...mkTodos(12)]), OMISSION, '12 open cards fit even when 12 more are closed')
  // The live snapshot replaces this list and carries its own count, so the list note must not appear next to it.
  const withSnapshot = buildChiefInstructions({ chief: agents[0], settings: {}, agents, project: mkProjects(1)[0], activeTodos: mkTodos(40), activeSnapshot: '[当前在飞工作态快照]' })
  assert.doesNotMatch(withSnapshot, OMISSION)
})

test('#186 携带包关联任务卡超过 10 张：写明「另有 N 张、共 M 张、用 list_todos」', () => {
  for (const total of [1, 9, 10, 11, 13, 50]) {
    const pack = buildChiefCarryPack({ topic: { id: 't-1', title: '话题' }, todos: mkTodos(total), agents })
    assertCappedList({ text: pack, rowPattern: TODO_ROW, total, limit: 10, note: carryTodosNote, label: `${total} 张关联卡` })
  }
})

test('#186 携带包对话：超过 6 条写明更早的至少 N 条未带入；超过 300 字的那条写明已截断与原文字数', () => {
  const pack = messages => buildChiefCarryPack({ topic: { id: 't-1', title: '话题' }, messages })
  const short = n => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `第${i + 1}条` }))
  const rowsOf = text => linesOf(text).filter(l => MESSAGE_ROW.test(l))
  const notesOf = text => linesOf(text).filter(l => OMISSION.test(l) && !MESSAGE_ROW.test(l))

  // Nothing cut: rows are the messages verbatim and no note follows, at the exact boundaries too.
  for (const n of [1, 5, 6]) {
    const text = pack(short(n))
    assert.deepEqual(rowsOf(text), short(n).map(m => `- [${m.role}]: ${m.content}`))
    assert.doesNotMatch(text, OMISSION, `${n} short messages`)
  }
  const exact = filler(300, '整三百')
  assert.equal(exact.length, 300)
  const atLimit = pack([{ role: 'user', content: exact }])
  assert.deepEqual(rowsOf(atLimit), [`- [user]: ${exact}`], 'a 300-char message is not cut')
  assert.doesNotMatch(atLimit, OMISSION)

  // One char over: the row keeps both ends (#416) and says how much was left out and how long the original is.
  const over = `${exact}尾`
  const overText = pack([{ role: 'assistant', content: over }])
  assert.deepEqual(rowsOf(overText), [`- [assistant]: ${over.slice(0, 89)}${gapNote(32, 301)}${over.slice(-180)}`])
  assert.deepEqual(notesOf(overText), [`- （以上有 1 条超过 300 字已截断。${WHERE_ORIGINALS}`], 'no "earlier" clause when nothing earlier was dropped')

  // Seven short messages: only the earlier-messages clause.
  const seven = pack(short(7))
  assert.equal(rowsOf(seven).length, 6)
  assert.equal(seven.includes('第1条'), false)
  assert.deepEqual(notesOf(seven), [`- （仅带入最近 6 条，更早的至少 1 条未带入。${WHERE_ORIGINALS}`])

  // Nine messages; long ones at index 1 (dropped with the earlier three, must not be counted), 4 and 8 (shown, clipped).
  const nine = short(9)
  for (const [i, n] of [[1, 5000], [4, 1234], [8, 301]]) nine[i] = { ...nine[i], content: filler(n, `长${i}`) }
  const nineText = pack(nine)
  const nineRows = rowsOf(nineText)
  assert.equal(nineRows.length, 6)
  assert.equal(nineRows.filter(r => r.includes('中间省略')).length, 2)
  assert.ok(nineRows[1].endsWith(`${gapNote(967, 1234)}${nine[4].content.slice(-178)}`), nineRows[1])
  assert.ok(nineRows[5].endsWith(`${gapNote(32, 301)}${nine[8].content.slice(-180)}`), nineRows[5])
  assert.equal(nineText.includes('长1'), false, 'the dropped long message is not shown')
  assert.deepEqual(notesOf(nineText), [`- （仅带入最近 6 条，更早的至少 3 条未带入；以上有 2 条超过 300 字已截断。${WHERE_ORIGINALS}`])
  assert.equal(linesOf(nineText).at(-1), notesOf(nineText)[0], 'the note closes the message list')
})

test('#186 审查变更摘要超过 8000 字：写明原文字数、上限与查看完整清单的只读命令', () => {
  const todo = { id: 'td-9', number: 9, title: '大改动', kind: 'code', worktreePath: '/wt', baseSha: 'abc1234def', baseBranch: 'release' }
  const project = { id: 'p-1', name: 'P', repoPath: '/repo', defaultBranch: 'trunk' }
  const review = (diffSummary, over = {}) => buildReviewPrompt({ todo: { ...todo, ...over.todo }, project: { ...project, ...over.project }, headSha: 'def', diffSummary })
  const note = (chars, base) => `（变更摘要已截断：原文 ${chars} 字，此处上限 8000 字，超出部分未列出。完整文件清单请在工作树内只读执行 \`git diff --name-status ${base}...HEAD\`（增删行数用 \`--numstat\`）。）`

  for (const size of [1, 7999, 8000]) {
    const summary = filler(size, 'M a.mjs')
    const text = review(summary)
    assert.equal(lineAfter(text, '## 变更摘要'), summary, `${size} chars arrive whole`)
    assert.doesNotMatch(text, OMISSION, `${size} chars: nothing announced`)
  }
  for (const size of [8001, 13199]) {
    const summary = filler(size, 'M a.mjs')
    const lines = linesOf(review(summary))
    const at = lines.indexOf('## 变更摘要')
    assert.equal(lines[at + 1], `${summary.slice(0, 7999)}…`, 'the cut itself is unchanged')
    assert.equal(lines[at + 2], note(size, 'abc1234def'))
    assert.ok(lines.indexOf('## 审查输出规范') > at + 2, 'the verdict rules still follow')
  }
  // The base of the suggested command follows the card: baseSha, then its base branch, then the project default.
  const long = filler(9000, 'M a.mjs')
  assert.ok(review(long, { todo: { baseSha: '' } }).includes(note(9000, 'release')))
  assert.ok(review(long, { todo: { baseSha: '', baseBranch: '' } }).includes(note(9000, 'trunk')))
  assert.ok(review(long, { todo: { baseSha: '', baseBranch: '' }, project: { defaultBranch: '' } }).includes(note(9000, 'main')))
  // A folder project has no git: the reviewer is pointed at the delivery folder instead.
  const folder = buildReviewPrompt({ todo: { ...todo, worktreePath: '' }, project: { ...project, mode: 'workspace' }, diffSummary: long })
  assert.ok(folder.includes('（变更摘要已截断：原文 9000 字，此处上限 8000 字，超出部分未列出。完整内容请直接只读核对交付目录 /repo 中的文件。）'))
  assert.equal(folder.includes('git diff'), false)
})

test('#186 总管 SOUL 与章程送达上限 = 存储上限：4000 字之后的内容首轮指令与热更新通知都能看到', () => {
  const TAIL = '【尾部红线】部署必须用户放行。'
  for (const size of [3990, 4000, 4001, 4600, MAX_SYSTEM_PROMPT_CHARS - TAIL.length]) {
    const soul = filler(size, '灵魂') + TAIL
    const charter = filler(size, '章程') + TAIL
    const input = { chief: chiefOf(soul), settings: { charter }, agents, projects: mkProjects(2) }
    const first = buildChiefInstructions(input)
    const notice = buildChiefRulesUpdateNotice(input)
    assert.equal(lineAfter(first, '## 核心灵魂（SOUL）'), soul, `SOUL ${soul.length} chars, first turn`)
    assert.equal(lineAfter(first, '## 工作台章程'), charter, `charter ${charter.length} chars, first turn`)
    assert.equal(lineAfter(notice, '### 核心灵魂（SOUL）'), soul, `SOUL ${soul.length} chars, rules update`)
    assert.equal(lineAfter(notice, '### 工作台章程'), charter, `charter ${charter.length} chars, rules update`)
  }
  // Text that did not come through the store is still bounded by the same cap, and the cut is marked.
  const huge = { chief: chiefOf(filler(MAX_SYSTEM_PROMPT_CHARS + 500, '灵魂')), settings: { charter: filler(MAX_CHARTER_CHARS + 500, '章程') }, agents }
  for (const section of [
    lineAfter(buildChiefInstructions(huge), '## 核心灵魂（SOUL）'), lineAfter(buildChiefInstructions(huge), '## 工作台章程'),
    lineAfter(buildChiefRulesUpdateNotice(huge), '### 核心灵魂（SOUL）'), lineAfter(buildChiefRulesUpdateNotice(huge), '### 工作台章程'),
  ]) {
    assert.equal(section.length, 20_000)
    assert.ok(section.endsWith('…'))
  }
})

test('#186 规则签名：分区哈希有固定基准值；4000 字之后的修改会改变签名', () => {
  // Golden hashes: a refactor that keeps the wording must not cause spurious rules updates on live sessions. A wording
  // change shows up here as the one partition it belongs to; renew only that hash.
  // #440: the signature became one hash per partition, taken from the text the notice shows.
  const fixed = { visualBlocks: '3d6a1bcf3af1', highlight: '2679b60ce5ea', completion: '2bcb1e4cc64d', visualDecision: '186271dcf2d4', agents: 'e7c00f6d85f2' }
  const golden = [
    [{ context: 'cbf2d0d78289', dispatch: 'd04503c7b56d', soul: '77c4db3d4001', charter: 'e3b0c44298fc' }, { chief: chiefOf(filler(208, '灵魂')), settings: { charter: '', maxConcurrentBuilds: 4, chiefReplyMaxChars: 1200, chiefVisualBlocksEnabled: false }, project: null, projects: mkProjects(11), agents, topic: { id: 't-1', autopilot: true } }],
    [{ context: '1ae63d127efc', dispatch: '42bdb2597ca7', soul: '0b3e137bf4e7', charter: '288e61fc6a3b' }, { chief: chiefOf(filler(4000, '灵魂')), settings: { charter: filler(4000, '章程'), maxConcurrentBuilds: 6, chiefVisualBlocksEnabled: false }, project: mkProjects(1)[0], projects: mkProjects(3), agents, topic: { id: 't-2', autopilot: false } }],
    [{ context: '83c1e84cb9d8', dispatch: '4d24086fb892', soul: '8fce04c9677c', charter: 'd309aca0093a' }, { chief: chiefOf('魂'), settings: { charter: filler(3999, '章程'), chiefVisualBlocksEnabled: false }, project: null, projects: mkProjects(2), agents, topic: null }],
  ]
  for (const [parts, input] of golden) {
    const [format, version, hashes] = computeChiefInstructionsKey(input).split(':')
    assert.deepEqual([format, version], ['parts', 'v7-topic-executor'])
    assert.deepEqual(Object.fromEntries(hashes.split(',').map(pair => pair.split('='))), { ...fixed, ...parts })
  }

  // The signature must change exactly when the text shown to the Chief changes. Before: a tail edit past char 4000
  // changed neither, so the edit was silently lost; a signature left at 4000 with delivery at 20000 would lose it too.
  const key = (soul, charter = '') => computeChiefInstructionsKey({ chief: chiefOf(soul), settings: { charter }, agents, projects: mkProjects(2) })
  const shown = (soul, charter = '') => {
    const text = buildChiefInstructions({ chief: chiefOf(soul), settings: { charter }, agents, projects: mkProjects(2) })
    return [lineAfter(text, '## 核心灵魂（SOUL）'), charter ? lineAfter(text, '## 工作台章程') : ''].join('\n@@\n')
  }
  const body = filler(4500, '正文')
  const full = filler(MAX_SYSTEM_PROMPT_CHARS - 1, '满')
  const pairs = [
    ['tail edit past 4000', `${body}【尾部A】`, `${body}【尾部B】`, true],
    ['edit at the last stored char', `${full}甲`, `${full}乙`, true],
    ['edit past the storage cap', `${full}甲多出来的一`, `${full}甲多出来的二`, false],
    ['identical', `${body}【尾部A】`, `${body}【尾部A】`, false],
  ]
  for (const [label, a, b, differs] of pairs) {
    assert.equal(shown(a) !== shown(b), differs, `SOUL ${label}: shown text differs = ${differs}`)
    assert.equal(key(a) !== key(b), differs, `SOUL ${label}: signature differs = ${differs}`)
    assert.equal(shown('魂', a) !== shown('魂', b), differs, `charter ${label}: shown text differs = ${differs}`)
    assert.equal(key('魂', a) !== key('魂', b), differs, `charter ${label}: signature differs = ${differs}`)
  }
})

function makeFakeAdapter({ onPrompt }) {
  const listeners = new Set()
  return {
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession({ sessionId }) { return { sessionId } },
    async prompt(sessionId, text) {
      const reply = await onPrompt(sessionId, text)
      for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: String(reply) })
      return { finishReason: 'stop' }
    },
    async cancel() { return { ok: true } },
    async close() {},
  }
}

async function waitFor(fn, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

test('#186 走真实存储与总管回合：新会话的提示词带显式说明；只改 SOUL / 章程尾部，现存会话也收到规则热更新', async t => {
  const { root, defer } = tempDir(t, 'ic-k186-')
  const runQueue = []
  let orch
  const adapter = makeFakeAdapter({ onPrompt: (sid, text) => new Promise(resolve => { runQueue.push({ sid, text, finish: val => resolve(val ?? 'ok') }) }) })
  const rt = createSessionRuntime({ dataDir: root, adapter, emitPluginEvent: (type, data) => { void orch?.handleRuntimeEvent({ type, data }) } })
  defer(() => rt.close())
  orch = createOrchestrator({ dataDir: root, workspaceDir: root, runtime: rt })
  defer(() => orch.dispose())
  defer(() => { while (runQueue.length) runQueue.shift().finish('done') })
  const { db } = orch

  // Every tool a note names is a registered read-only tool, so the pointer is something the Chief can actually call.
  const named = new Set([projectsNote(1, 21), activeNote(1, 13), carryTodosNote(1, 11), WHERE_ORIGINALS].flatMap(s => [...s.matchAll(/`([a-z_]+)`/g)].map(m => m[1])))
  assert.deepEqual([...named].sort(), ['get_document', 'get_todo_conversation', 'get_todo_detail', 'get_topic_messages', 'list_documents', 'list_projects', 'list_todos'])
  for (const name of named) assert.equal(orch.tools.get(name)?.readOnly, true, `${name} is a registered read-only tool`)

  for (let i = 1; i <= 23; i += 1) db.createProject({ name: `k186-${i}`, displayName: `项目${i}`, mode: 'workspace' })
  const projectCount = db.listProjects().length
  assert.ok(projectCount > 20)
  const topic = db.createTopic({ title: '长话题', projectId: '', autopilot: true })
  // Twelve earlier messages: six get shown, six do not. The turn only reads a recent window of the topic, so the
  // note states a floor ("至少 N 条"). The floor must be real: at least one, never more than the true six.
  for (let i = 1; i <= 12; i += 1) {
    db.appendTopicMessage(topic.id, { role: i % 2 ? 'user' : 'assistant', content: i === 8 || i === 11 ? filler(900, `长文${i}`) : `历史第${i}条` })
  }
  const turn = async content => {
    await orch.sendTopicMessage({ topicId: topic.id, content })
    await waitFor(() => runQueue.some(j => j.text.includes(content)), `chief turn: ${content}`)
    return runQueue.splice(runQueue.findIndex(j => j.text.includes(content)), 1)[0]
  }
  const settle = async (job, reply) => { job.finish(reply); await waitFor(() => !db.getTopic(topic.id).running, 'chief turn settled') }

  // Turn 1: a fresh session on a topic with history. Project map and carry pack both say what they left out.
  const t1 = await turn('第一轮继续推进')
  assert.ok(linesOf(t1.text).includes(projectsNote(projectCount - 20, projectCount)), 'project map note with the real counts')
  assert.equal(linesOf(t1.text).filter(l => /^- \S+ 项目\d+ \(workspace\)/.test(l)).length, 20)
  const carryNote = linesOf(t1.text).find(l => l.includes('未带入')) || ''
  const floor = /^- （仅带入最近 6 条，更早的至少 (\d+) 条未带入；以上有 2 条超过 300 字已截断。/.exec(carryNote)
  assert.ok(floor, `carry pack note: ${carryNote}`)
  assert.ok(Number(floor[1]) >= 1 && Number(floor[1]) <= 6, `"至少 ${floor[1]} 条" is a true floor of the six earlier messages`)
  assert.ok(carryNote.endsWith(WHERE_ORIGINALS))
  assert.deepEqual(linesOf(t1.text).filter(l => /^- \[(user|assistant)\]: /.test(l)).map(l => l.slice(0, 22)).filter(l => l.includes('历史第')), ['- [user]: 历史第7条', '- [user]: 历史第9条', '- [assistant]: 历史第10条', '- [assistant]: 历史第12条'])
  for (const i of [8, 11]) {
    const long = filler(900, `长文${i}`)
    assert.ok(linesOf(t1.text).includes(`- [${i % 2 ? 'user' : 'assistant'}]: ${long.slice(0, 89)}${gapNote(631, 900)}${long.slice(-180)}`), `message ${i} arrives with both ends`)
  }
  await settle(t1, '收到')

  // Turn 2: the SOUL grows past 4000 chars. The live session gets the whole text in a rules update.
  const chief = db.getAgent(db.getSettings().chiefAgentId)
  const body = filler(4600, '灵魂正文')
  db.saveAgent({ ...chief, systemPrompt: `${body}【SOUL尾部A】` })
  const t2 = await turn('第二轮 SOUL 变长')
  assert.equal(t2.sid, t1.sid, 'same live session')
  assert.match(t2.text, /灵魂与规则热更新/)
  assert.equal(lineAfter(t2.text, '### 核心灵魂（SOUL）'), `${body}【SOUL尾部A】`)
  await settle(t2, '收到')

  // Turn 3: only the tail (after char 4600) changes. Before this card the signature ignored it and nothing was sent.
  db.saveAgent({ ...db.getAgent(chief.id), systemPrompt: `${body}【SOUL尾部B】` })
  const t3 = await turn('第三轮只改 SOUL 尾部')
  assert.equal(t3.sid, t1.sid)
  assert.match(t3.text, /灵魂与规则热更新/, 'a tail-only SOUL edit reaches the live session')
  assert.equal(lineAfter(t3.text, '### 核心灵魂（SOUL）'), `${body}【SOUL尾部B】`)
  await settle(t3, '收到')

  // Turn 4 and 5: the same for the workbench charter.
  const charterBody = filler(5200, '章程正文')
  db.updateSettings({ charter: `${charterBody}【章程尾部A】` })
  const t4 = await turn('第四轮章程变长')
  assert.equal(lineAfter(t4.text, '### 工作台章程'), `${charterBody}【章程尾部A】`)
  await settle(t4, '收到')
  db.updateSettings({ charter: `${charterBody}【章程尾部B】` })
  const t5 = await turn('第五轮只改章程尾部')
  assert.match(t5.text, /灵魂与规则热更新/, 'a tail-only charter edit reaches the live session')
  assert.equal(lineAfter(t5.text, '### 工作台章程'), `${charterBody}【章程尾部B】`)
  await settle(t5, '收到')

  // Turn 6: nothing changed, so no rules update is sent (the signature is stable, not merely always different).
  const t6 = await turn('第六轮无变化')
  assert.doesNotMatch(t6.text, /灵魂与规则热更新/)
  await settle(t6, '收到')
})
