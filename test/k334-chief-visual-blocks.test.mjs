// @tier integration @area topics settings
// #334 大总管可视块：提示词与开关、消息 meta 白名单、诊断统计按正文字数（proseChars）对齐 overLength。
// 断言打真实入口：真 createCoreEngine 的 MCP 工具表与 get-diagnostics RPC，运行时用内存假 runtime。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openCoreDb } from '../src/core/db.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import {
  CHIEF_VISUAL_BLOCK_RULES, buildChiefInstructions, buildChiefRulesUpdateNotice, buildFollowUpPrompt,
  buildReplyDisciplineSection, buildReviewPrompt, buildWorkerPrompt, computeChiefInstructionsKey,
} from '../src/core/prompts.mjs'
import { buildReplyLengthMeta, countReplyChars } from '../src/shared/reply-length.mjs'
import { parseVisualBlock } from '../src/shared/visual-block.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const CHIEF_SESSION = 'sess-k334-chief'

const fence = data => `\`\`\`wishrun-visual\n${JSON.stringify(data)}\n\`\`\``
const STEPS = fence({
  v: 1, type: 'steps', title: '进度', summary: '两步完成一步',
  steps: Array.from({ length: 10 }, (_, i) => ({ label: `步骤 ${i + 1}`, status: 'done', note: '说明'.repeat(25) })),
})

function createFakeRuntime() {
  const sessions = new Map()
  const runs = []
  let seq = 0
  return {
    runs,
    createSession({ agent = 'hermes' } = {}) {
      const id = `sess-k334-${++seq}`
      sessions.set(id, { id, agent, running: false, messages: [] })
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig() {},
    run(sessionId, prompt) {
      sessions.get(sessionId).running = true
      const run = { sessionId, prompt: String(prompt), run_id: `run-k334-${++seq}` }
      runs.push(run)
      return { run_id: run.run_id }
    },
    isRunning: id => Boolean(sessions.get(id)?.running),
    async stop(id) { const s = sessions.get(id); if (s) s.running = false; return { ok: true } },
    setReply(id, text) {
      const s = sessions.get(id)
      s.running = false
      s.messages = [{ role: 'user', content: 'q' }, { role: 'assistant', content: text }]
    },
    messages: id => ({ messages: sessions.get(id)?.messages || [] }),
    listSessions: () => [...sessions.values()].map(s => ({ ...s, is_running: s.running })),
  }
}

async function withEngine(run) {
  const root = makeTempRoot('ic-k334-')
  const runtime = createFakeRuntime()
  const engine = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime,
    adapters: new Map(), defaultHarness: 'hermes-acp', log: quiet,
  })
  try {
    await run({ engine, runtime, db: engine.db })
  } finally {
    engine.dispose?.()
    rmSync(root, { recursive: true, force: true })
  }
}

test('k334 meta：总管带图回复经 get_topic_messages 读出 proseChars 与 visualBlocks，且与超限判定一致', () => withEngine(async ({ engine, runtime, db }) => {
  db.updateSettings({ chiefReplyMaxChars: 400 })
  const { topic } = await engine.dispatchRpc('create-topic', { title: 'k334 话题' })
  const reply = async text => {
    await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: '问一句' })
    const run = runtime.runs.at(-1)
    runtime.setReply(run.sessionId, text)
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: run.sessionId, runId: run.run_id } })
    return run.sessionId
  }
  const withChart = `结论：进度过半。\n\n${STEPS}`
  const longProse = `${'字'.repeat(500)}\n\n${STEPS}`
  const plain = '只有一句话。'
  await reply(withChart)
  await reply(longProse)
  const sessionId = await reply(plain)

  const res = await engine.tools.get('get_topic_messages').execute({ topic_id: topic.id }, { identity: { sessionId } })
  assert.equal(res.ok, true)
  const metas = res.data.messages.filter(m => m.role === 'assistant').map(m => m.meta)
  assert.equal(metas.length, 3)
  for (const [i, text] of [withChart, longProse, plain].entries()) {
    const want = buildReplyLengthMeta(text, 400)
    assert.deepEqual(metas[i], want, `reply ${i}`)
    assert.equal(metas[i].overLength, metas[i].proseChars > metas[i].replyLimit, `reply ${i}: 判定与读到的正文字数一致`)
  }
  assert.ok(metas[0].charCount > 400 && metas[0].proseChars < 400, '样例要能区分全文与正文两种口径')
  assert.deepEqual(metas.map(m => m.visualBlocks), [1, 1, 0])
  assert.deepEqual(metas.map(m => m.overLength), [false, true, false])
}))

test('k334 meta：白名单只放行这两个数字，未知字段与本机路径仍被挡住', () => withEngine(async ({ engine, db }) => {
  const topic = db.createTopic({ title: '脱敏' })
  db.updateTopic(topic.id, { sessionId: CHIEF_SESSION })
  db.appendTopicMessage(topic.id, { role: 'assistant', content: '旧消息', meta: { charCount: 3, replyLimit: 1200, overLength: false, docRefs: [] } })
  db.appendTopicMessage(topic.id, { role: 'assistant', content: '新消息', meta: { ...buildReplyLengthMeta('新消息'), baseDir: '/srv/private', visualBlocksRaw: 'x' } })
  const res = await engine.tools.get('get_topic_messages').execute({ topic_id: topic.id }, { identity: { sessionId: CHIEF_SESSION } })
  const [old, fresh] = res.data.messages.map(m => m.meta)
  assert.deepEqual(old, { charCount: 3, replyLimit: 1200, overLength: false, docRefs: [] }, '#333 之前的消息输出不变，不补字段')
  assert.deepEqual(fresh, buildReplyLengthMeta('新消息'))
}))

test('k334 诊断：超限次数、最长与平均都按正文字数，不含可视块 JSON', () => withEngine(async ({ engine, db }) => {
  const topic = db.createTopic({ title: '统计' })
  db.updateSettings({ chiefReplyMaxChars: 400 })
  const add = (content, meta) => db.appendTopicMessage(topic.id, { role: 'assistant', content, meta })
  const chart = `${'图'.repeat(100)}\n\n${STEPS}`
  const over = `${'长'.repeat(600)}\n\n${STEPS}`
  add(chart, buildReplyLengthMeta(chart, 400))
  add(over, buildReplyLengthMeta(over, 400))
  add('旧'.repeat(450), { charCount: 450, replyLimit: 400, overLength: true, docRefs: [] }) // #73–#332 的消息
  add(chart, {}) // #73 之前的消息没有字数 meta，按内容现算
  add('短'.repeat(50), {})

  const { chiefReplies } = await engine.dispatchRpc('get-diagnostics', {})
  const rows = [...chiefReplies.recent].reverse()
  const prose = [buildReplyLengthMeta(chart).proseChars, buildReplyLengthMeta(over).proseChars, 450, buildReplyLengthMeta(chart).proseChars, 50]
  assert.deepEqual(rows.map(r => r.proseChars), prose)
  assert.deepEqual(rows.map(r => r.charCount), [countReplyChars(chart), countReplyChars(over), 450, countReplyChars(chart), 50], '全文字数保留')
  assert.deepEqual(rows.map(r => r.visualBlocks), [1, 1, 0, 1, 0])
  assert.deepEqual(rows.map(r => r.measured), [true, true, true, false, false])
  assert.deepEqual(rows.map(r => r.overLength), [false, true, true, false, false])
  for (const r of rows) assert.equal(r.overLength, r.proseChars > r.replyLimit)
  assert.ok(rows[0].charCount > 400, '样例的全文字数必须超过上限，才能区分两种口径')
  assert.equal(chiefReplies.overLengthCount, 2)
  assert.equal(chiefReplies.maxChars, Math.max(...prose))
  assert.equal(chiefReplies.avgChars, Math.round(prose.reduce((a, b) => a + b, 0) / prose.length))
}))

// ── 提示词、开关与设置 ──────────────────────────────────────────────────────────────────────────────
// 第二轮 V2 复测（r3）后用户批准接入的规则正文（去掉首尾空白）的 SHA-256。改动规则必须重新实测，再更新这个值。
const VERIFIED_RULES_SHA256 = '03062309245d87262d584123d7181904d721adc409605ed0f8bb4c8b14c4faeb'
const PROMPT_INPUT = {
  chief: { id: 'chief-a', name: '总管', systemPrompt: '灵魂' },
  project: { id: 'proj-a', name: '示例项目', mode: 'repo', defaultBranch: 'main', testCommand: 'npm test' },
  projects: [{ id: 'proj-a', name: '示例项目', mode: 'repo' }],
  topic: { id: 'topic-a', number: 1, title: '话题', autopilot: true },
  agents: [{ id: 'chief-a', name: '总管', role: 'chief' }, { id: 'agent-a', name: '主程', role: 'worker', harness: 'hermes-acp', authMode: 'native' }],
}
const withSwitch = on => ({ ...PROMPT_INPUT, settings: { chiefReplyMaxChars: 1500, charter: '章程', ...(on === undefined ? {} : { chiefVisualBlocksEnabled: on }) } })

test('k334 提示词：规则与复测后批准接入的原文逐字一致，示例能被渲染器接受，没有 compare 类型', () => {
  assert.equal(createHash('sha256').update(CHIEF_VISUAL_BLOCK_RULES).digest('hex'), VERIFIED_RULES_SHA256)
  assert.match(CHIEF_VISUAL_BLOCK_RULES, /多方案对比、多维取舍只用 Markdown 表格/)
  assert.doesNotMatch(CHIEF_VISUAL_BLOCK_RULES, /"type":"compare"/)
  const blocks = [...CHIEF_VISUAL_BLOCK_RULES.matchAll(/```wishrun-visual\n([\s\S]*?)\n```/g)].map(m => parseVisualBlock(m[1]))
  assert.deepEqual(blocks.map(b => b.ok && b.block.type), ['bar', 'steps'])
})

test('k334 提示词：开启时紧跟回复长度纪律写入一次，关闭时与没有这段规则逐字节一致', () => {
  const on = buildChiefInstructions(withSwitch(true))
  const off = buildChiefInstructions(withSwitch(false))
  const anchor = buildReplyDisciplineSection(1500)
  assert.equal(on.split(`${anchor}\n\n${CHIEF_VISUAL_BLOCK_RULES}\n\n`).length, 2)
  assert.equal(off, on.replace(`\n\n${CHIEF_VISUAL_BLOCK_RULES}`, () => ''))
  assert.doesNotMatch(off, /wishrun-visual|可视块/)
  assert.equal(buildChiefInstructions(withSwitch(undefined)), on, '设置缺失时按默认开启')
})

test('k334 提示词：主程、审查官与续跑提示词不带可视块规则', () => {
  const todo = { id: 'td-a', number: 1, title: '任务', spec: '说明', kind: 'code', branchName: 'b', worktreePath: '/srv/wt' }
  const input = { ...withSwitch(true), todo, agent: PROMPT_INPUT.agents[1], reviewer: { id: 'rev-a', name: '审查官', role: 'reviewer' } }
  for (const build of [buildWorkerPrompt, buildReviewPrompt, buildFollowUpPrompt]) {
    const text = build(input)
    assert.ok(text.length > 100, build.name)
    assert.doesNotMatch(text, /wishrun-visual/, build.name)
  }
})

test('k334 签名与热更新：开关改变签名，开启时补发规则全文，关闭时明确停用', () => {
  const key = on => computeChiefInstructionsKey(withSwitch(on))
  assert.notEqual(key(true), key(false))
  assert.equal(key(undefined), key(true))
  const notice = on => buildChiefRulesUpdateNotice(withSwitch(on))
  assert.equal(notice(true).split(CHIEF_VISUAL_BLOCK_RULES).length, 2)
  assert.ok(!notice(false).includes(CHIEF_VISUAL_BLOCK_RULES))
  assert.match(notice(false), /会话可视块已关闭.*不要再写 `wishrun-visual`/)
})

test('k334 设置：默认开启，关闭后写库、重开仍关闭，保存别的设置不会改回；旧库补列后为开启', () => {
  const dir = makeTempRoot('ic-k334-')
  try {
    let db = openCoreDb({ dataDir: dir })
    assert.equal(db.getSettings().chiefVisualBlocksEnabled, true)
    assert.equal(db.updateSettings({ chiefVisualBlocksEnabled: false }).chiefVisualBlocksEnabled, false)
    const other = db.updateSettings({ retentionDays: 40, newTopicAutopilotDefault: true, updateCheckEnabled: true })
    assert.deepEqual([other.chiefVisualBlocksEnabled, other.retentionDays, other.newTopicAutopilotDefault, other.updateCheckEnabled], [false, 40, true, true])
    db.close()
    db = openCoreDb({ dataDir: dir })
    assert.equal(db.getSettings().chiefVisualBlocksEnabled, false)
    db.close()

    const raw = new DatabaseSync(join(dir, 'infinite-code.sqlite'))
    raw.exec('ALTER TABLE settings DROP COLUMN chief_visual_blocks_enabled')
    raw.close()
    db = openCoreDb({ dataDir: dir })
    assert.deepEqual([db.getSettings().chiefVisualBlocksEnabled, db.getSettings().retentionDays], [true, 40])
    db.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('k334 真实入口：同一话题里关掉再打开开关，下一轮分别收到停用说明和规则全文', () => withEngine(async ({ engine, runtime }) => {
  const { topic } = await engine.dispatchRpc('create-topic', { title: 'k334 开关' })
  const turn = async text => {
    await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: text })
    const run = runtime.runs.at(-1)
    runtime.setReply(run.sessionId, '好。')
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: run.sessionId, runId: run.run_id } })
    return run
  }
  const first = await turn('第一问')
  assert.ok(first.prompt.includes(CHIEF_VISUAL_BLOCK_RULES), '首轮带规则')
  assert.doesNotMatch((await turn('第二问')).prompt, /可视块/, '规则没变时不重复发送')

  await engine.dispatchRpc('save-settings', { chiefVisualBlocksEnabled: false })
  const off = await turn('第三问')
  assert.equal(off.sessionId, first.sessionId, '同一会话')
  assert.match(off.prompt, /会话可视块已关闭/)
  assert.ok(!off.prompt.includes(CHIEF_VISUAL_BLOCK_RULES))

  await engine.dispatchRpc('save-settings', { chiefVisualBlocksEnabled: true })
  assert.ok((await turn('第四问')).prompt.includes(CHIEF_VISUAL_BLOCK_RULES))

  await engine.dispatchRpc('save-settings', { chiefVisualBlocksEnabled: false })
  const { topic: fresh } = await engine.dispatchRpc('create-topic', { title: 'k334 关闭后新建' })
  await engine.dispatchRpc('send-topic-message', { topicId: fresh.id, content: '新话题' })
  assert.doesNotMatch(runtime.runs.at(-1).prompt, /wishrun-visual|可视块/, '关闭时新会话完全不提')
}))
