// @tier integration @area todos
// #348 Hard stops ahead of the text deliverable judgment: a reply that only announces work (plan_only), and a report
// the spec wants stored with save_document that never was (document_missing). The replies marked #345 are the real ones.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { kernelText } from '../frontend/src/lib/i18n/kernel.js'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import { createCoreEngine, isFullReport, judgeTextDeliverable, requiresSavedDocument } from '../src/core/index.mjs'
import { isDirectAnswer } from '../src/core/text-deliverable.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { createRuntimeEventForwarder } from './helpers/runtime-event-forwarder.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const SAVE_SPEC = '【必须产出】真实基线与路线图。\n\n最终 save_document 保存完整报告并贴 reference；长证据放文档，回复只给结论+引用。'
const PLAN = '先做换序复测。这次另构建一个 v7，也就是 v6 去掉离屏跳过、只留卡片 memo，用来直接判断 `content-visibility` 有没有副作用。计时串行跑两轮，第二轮顺序反过来。' // #345
const NARRATION = [
  '先加载项目技能，再看仓库现状。四组交互对比都是 rc=0，v6 在低速率流式下的结果还没看，现在汇总。',
  '- **v3**：增量按帧合并。\n- **v4**：视图按需加载，加上压缩和缓存。',
  '| 场景 | v0 现状 | v1 缓存格式化器 |\n|---|---|---|\n| 每次按键 | 37.2 ms | 21.7 ms |',
  '先看这 7 条的断言内容，再把 v1、v2、v3 各跑一遍同一组前端测试，分清是哪一处改动引起的。'.repeat(40),
  '写报告前还差一项：看板有运行中卡片时，每秒一次的刷新在空闲时要花多少。写进报告前先换个顺序复测，并补上 v4，把这两种可能分开。',
].join('\n\n') // shape and ending of the first #345 delivery
const REPORT = ['一、基线', '二、可删除项', '三、路线图']
  .map(title => `## ${title}\n\n${'每次按键的主线程耗时从 37.2 ms 降到 11.3 ms，数据来自三轮采样。'.repeat(20)}`).join('\n\n')
const SECTIONED = NARRATION.split('\n\n').map((part, i) => `## ${['读取项目', '计时中', '已有数据', '对比', '待复测'][i]}\n\n${part}`).join('\n\n')
const ORDERS_DOCUMENT = [
  SAVE_SPEC,
  '最终用 save_document 保存完整方案文档并在回复中原样贴 reference',
  '5. **交付**：`save_document` 保存报告并关联本卡；会话摘要 ≤1200 字',
  '- 一份完整 Markdown 总方案用 save_document 保存并关联本卡',
  '边界：只读。报告 `save_document` 保存并关联本卡。',
  '只读 + 临时目录。最终 save_document 完整报告并贴 reference；缺失写「无记录」。',
  '请将完整报告保存到知识库，必须使用 save_document。',
  '请将完整报告保存到知识库。必须使用 `save_document`。',
  '把完整方案存入知识库（必须使用 save_document）。',
  '用 save_document 把完整的报告写入知识库',
  '调用 `save_document` 后在回复中贴出 reference',
  '先回答根因是什么？完整报告用 save_document 保存。',
  '梳理 save_document 的用法，并用 save_document 保存完整报告。',
  '用 save_document 保存完整报告并说明如何复现。',
  'Save the full report with save_document and paste the reference.',
  '用 save_document 把完整的调研报告写入知识库',
  '用 save_document 把本轮的报告写入知识库',
  '用 save_document 将首屏性能与会话流的结论材料存入知识库',
  '最终 save_document 完整报告并关联本卡',
  '用 save_document 提交完整的报告',
  '最终 save_document 报告，回复只给结论',
]
const ORDERS_NO_DOCUMENT = [
  '', '把结果写在回复里，不需要另存文档。', '输出验收报告（交付正文 + 必要 MD 文档）',
  '无需 save_document 保存报告，直接在回复里给结论。',
  '如出图，由 `save_document` 引用本地路径自动转附件',
  '超长需 save_document 成文档卡片',
  '如果报告超过 1200 字，可用 save_document 保存完整报告。',
  '阅读 `mcp-tools.mjs`（ask_user/create_card/save_document 等）的实现并总结',
  'save_document 返回的 reference 怎么用？只在回复里回答。',
  'save_document 返回的 reference 怎么用，只在回复里回答。',
  '用 save_document 保存报告后返回的 reference 是什么意思，只在回复里回答。',
  '怎么使用 save_document 保存报告？',
  '解释 save_document 保存报告的用法，只在回复里回答。',
  '报告用 save_document 保存，还是直接贴在正文里？',
  '无须使用 save_document 保存报告，结论写在回复里。',
  '截图用 save_document 保存成附件，结论写在回复里。',
  'save_document 返回的报告链接打不开，结论写在回复里。',
  '用 save_document 把完整的截图存成附件，结论写在回复里。',
  '选 A 还是 B？把结果写在回复里，不使用 save_document 生成报告。',
  '对比 save_document 和直接贴报告的优缺点，把结果写在回复里',
]
// Plans that name a cause as something still to be found, not as the reason for an order.
const CAUSE_PLANS = [
  '先做一轮性能测试，再定位每次点击后页面卡顿的原因，最后把详细数据和修复建议发给你。',
  '先构建 v7 副本，再比较两轮计时出现差距的原因，最后把完整的对照表和结论一起发给你。',
  '先复现一次页面卡顿，再抓火焰图找出渲染变慢的原因，最后把结论和改法一起发给你。',
  '先做一轮性能测试，再查清卡顿的原因是什么，最后把详细数据和修复建议一起发给你。',
]
const reference = id => `[完整报告](/api/documents/${id} "14021 字")`
const reasonOf = input => judgeTextDeliverable({ kind: 'research', ...input }).reason

test('#348 规则 A：只写计划的短回复判不充分，提示要求在原会话继续', () => {
  const verdict = judgeTextDeliverable({ text: PLAN, kind: 'research', toolCalls: 0 })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, 'plan_only')
  assert.match(verdict.hint, /原会话继续执行/)
  for (const kind of ['question', 'content', 'research', 'ops', 'deploy']) {
    assert.equal(reasonOf({ text: PLAN, kind }), 'plan_only', kind)
  }
  for (const text of [
    '接下来核对 `src/server.mjs` 的路由，再把三组数据补齐，最后统一汇总成表格放进报告里给你看。',
    '我将核对 `src/server.mjs` 的路由与鉴权逻辑，然后补齐三组数据，并把结果整理成表格放进报告。',
    '准备先读 `docs/ARCHITECTURE.md` 的调度章节，再核对队列表结构，两处都看完后统一给出判断。',
    '收到，先核对 `src/core/db.mjs` 的迁移顺序，再确认旧库是否通过，两项都看完后统一给出判断。',
  ]) assert.equal(reasonOf({ text }), 'plan_only', text)
  // Naming a result is not having one.
  for (const text of [
    '先做一轮换序复测，记录退出码和耗时，再对比两轮数据，最后给你完整的分析报告和结论。',
    '先做一轮换序复测，记录时间戳和耗时，再对比两轮数据，最后给你完整的分析报告和结论。',
    '先构建 v7 副本，确保退出码为 0，再把两轮计时跑完并汇总成表格，最后给你完整的结论。',
    '先核对两轮计时的原始数据，确认无误，再汇总已完成的四组对比，最后统一写进分析报告。',
  ]) assert.equal(reasonOf({ text }), 'plan_only', text)
  assert.equal(reasonOf({ kind: 'question', text: '先做一轮换序复测，再对比两组数据，因为单次测量的噪声太大，直接下结论并不可靠。' }), 'plan_only')
  // The cause is what the worker is still looking for.
  for (const text of [
    ...CAUSE_PLANS,
    '先做一轮性能测试，再确认页面卡顿是不是因为缓存没有命中，最后把详细数据和修复建议发给你。',
    '先做一轮性能测试，再查清卡顿是由于渲染还是由于请求，最后把详细数据和修复建议发给你。',
  ]) assert.equal(reasonOf({ kind: 'question', text }), 'plan_only', text)
  // A reason does not turn the worker's own investigation into an answer.
  assert.equal(reasonOf({ kind: 'question', text: '先核对 `src/core/db.mjs` 的迁移顺序，再看编排器的出队逻辑，因为两边都有可能出问题。' }), 'plan_only')
  // Tools ran, but the turn still stops at the next step.
  assert.equal(reasonOf({ text: '四组对比已经跑起来，数据还没有汇总。先换个顺序复测 `v4` 与 `v6`，把两种可能分开。', toolCalls: 6 }), 'plan_only')
})

test('#348 规则 A 不误伤：短结论、文档引用、以「先」给出的答案', () => {
  for (const text of [
    '建议选 B，因为它只改一个文件，回滚成本最低，而且不影响正在运行的任务卡。',
    '先合入再部署，因为部署脚本读取的是 main 的最新提交，顺序反过来会把旧版本再发一遍。',
    '先做 A，因为它不依赖其他卡，改动也最小，合入后就能看到效果，B 可以等下一轮再排。',
    '先做数据库迁移，再启动服务，因为新版本启动时会直接读取迁移后的表结构，顺序反了会报错。',
    '先跑数据库迁移，然后部署新版本，因为新版本启动时会直接读取迁移后的表结构，反过来会报错。',
    '先升级数据库，然后重启服务，由于服务启动时会校验表结构版本，顺序反了会直接退出并报错。',
    '不需要，因为 launchd 会在进程退出后自动拉起，再加一层守护只会让两边互相抢端口。',
  ]) assert.deepEqual(judgeTextDeliverable({ text, kind: 'question', toolCalls: 0, spec: '选 A 还是 B？把结论写在回复里。' }),
    { ok: true, reason: '', hint: '' }, text)
  for (const text of [
    `先核对了文档是否落盘，现在给出引用。${reference('doc-full-report')}，核心结论见第 5 节的判定表。`,
    '先核对 `src/core/db.mjs` 的迁移顺序。旧库升级已验证，三张表的行数与升级前一致，没有发现丢失。',
  ]) assert.equal(reasonOf({ text }), '', text)
  for (const text of [
    '先跑了一轮换序复测，退出码 0，两轮耗时分别是 21.7 ms 和 22.1 ms，差距在噪声范围内。',
    '先跑了一轮换序复测，退出码为 0，两轮耗时分别是 21.7 ms 和 22.1 ms，差距在噪声范围内。',
    '先核对了三张表的迁移顺序，没有发现丢失，行数与升级前一致，抽查的二十条记录内容也相同。',
  ]) assert.equal(reasonOf({ text, toolCalls: 2 }), '', text)
  for (const text of [
    '即将上线：WishRun 会话可视块，趋势、对比和进度都能直接画在回复里。升级后默认开启，随时可以在设置里关闭，不影响已有会话。',
    '我们将在新年推出三套配色，每套都支持明暗两种主题。现在更新即可预览，欢迎把你的想法告诉我们。',
  ]) assert.equal(reasonOf({ kind: 'content', text }), '', text)
  const observed = '三处配置已经改完并重启了服务，`launchctl print` 显示运行正常。先观察一天，再决定要不要放量。'
  assert.equal(reasonOf({ kind: 'ops', text: observed, toolCalls: 4 }), '')
  // The exemption is for a reasoned answer to a question; an unsupported claim is still refused.
  assert.equal(reasonOf({ kind: 'question', text: '经过全面分析我认为这套架构整体上比较清晰，各层之间职责分明，后续按部就班推进即可满足目标。' }), 'no_evidence')
  assert.equal(reasonOf({ kind: 'question', text: '建议选 B，因为更好。' }), 'too_short')
})

test('#348 规则 B：任务书要求存文档而本卡没有文档，正文又是过程流水时判不充分', () => {
  const verdict = judgeTextDeliverable({ text: NARRATION, kind: 'research', toolCalls: 153, spec: SAVE_SPEC })
  assert.equal(verdict.reason, 'document_missing')
  assert.match(verdict.hint, /请先用 save_document 保存完整报告并在回复中贴出返回的 reference/)
  // Without the requirement the same text keeps its former result.
  assert.equal(reasonOf({ text: NARRATION, toolCalls: 153, spec: '把结果写在回复里。' }), '')
  const summary = `报告已写完，核心结论见 \`src/server.mjs\`：首屏从 1802 ms 降到 1064 ms，已验证三轮。`
  assert.equal(reasonOf({ text: summary, toolCalls: 12, spec: SAVE_SPEC }), 'document_missing')
  assert.equal(reasonOf({ text: `${summary}\n${reference('doc-full-report')}`, toolCalls: 12, spec: SAVE_SPEC, hasDocument: true }), '')
})

test('#348 规则 B 口径：正文本身就是完整长报告时放行，由总管决定是否补存文档', () => {
  assert.equal(isFullReport(REPORT), true)
  assert.equal(reasonOf({ text: REPORT, toolCalls: 20, spec: SAVE_SPEC }), '')
  assert.equal(isFullReport(NARRATION), false)
  assert.equal(isFullReport(`${REPORT}\n\n先换个顺序复测，并补上 v4。`), false, 'a report cut off at a planned step is not complete')
  assert.equal(isFullReport(REPORT.slice(0, 900)), false)
})

test('#348 规则 B：给过程流水加上小标题，不会变成完整报告', () => {
  assert.equal(isFullReport(SECTIONED), false)
  assert.equal(reasonOf({ text: SECTIONED, toolCalls: 153, spec: SAVE_SPEC }), 'document_missing')
  for (const words of [
    '写报告前还差一项数据。', '还没写报告。', '尚未写报告。', '尚未完成报告。', '报告还没写完。', '待写报告。',
    '四组数据还没有汇总。', 'v6 的结果还没看。', '两轮计时待汇总。',
  ]) assert.equal(isFullReport(REPORT.replace('## 二、', `${words}\n\n## 二、`)), false, words)
  assert.equal(isFullReport(`${REPORT}\n\n写进报告前先换个顺序复测，并补上 v4。`), false)
  // Finished work, and limits stated by a finished report.
  for (const words of [
    '三处已改完，退出码 0。', '真机数据尚未覆盖手机，列入后续验证。', '原报告未写明的两个字段已经补全。',
  ]) assert.equal(isFullReport(REPORT.replace('## 二、', `${words}\n\n## 二、`)), true, words)
})

test('#348 只有明确要求保存报告的任务书才触发规则 B', () => {
  for (const spec of ORDERS_DOCUMENT) assert.equal(requiresSavedDocument(spec), true, spec)
  for (const spec of ORDERS_NO_DOCUMENT) assert.equal(requiresSavedDocument(spec), false, spec)
  // Settlement judges every spec and reply on the main thread, so a long run of blanks must not stall it.
  const blanks = ' '.repeat(40_000)
  for (const input of [
    { text: '短', spec: `save_document${' '.repeat(5000)}x 报告` },
    { text: `退出码${blanks}为${blanks}x` },
    { text: `## 一${' \n'.repeat(40_000)}报告` },
  ]) {
    const started = performance.now()
    assert.equal(reasonOf(input), 'too_short')
    assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`)
  }
  // The two reviewed specs through the whole judgment.
  const answer = 'reference 是一段 Markdown 链接，原样贴进回复即可，界面会显示成文档卡片，实现见 `src/shared/reply-length.mjs`。'
  assert.equal(reasonOf({ kind: 'question', text: answer, spec: 'save_document 返回的 reference 怎么用？只在回复里回答。' }), '')
  assert.equal(reasonOf({ text: NARRATION, toolCalls: 153, spec: '请将完整报告保存到知识库，必须使用 save_document。' }), 'document_missing')
})

test('#348 变形词不变量：给「报告」加修饰词、把「原因」换成别的说法，判定都不变', () => {
  let variants = 0
  for (const [specs, expected] of [[ORDERS_DOCUMENT, true], [ORDERS_NO_DOCUMENT, false]]) {
    for (const spec of specs.filter(s => s.includes('报告'))) {
      for (const word of ['调研', '详细', '正式', '最终', '完整分析']) {
        const variant = spec.replaceAll('报告', `${word}报告`)
        assert.equal(requiresSavedDocument(variant), expected, variant)
        variants++
      }
    }
  }
  for (const plan of CAUSE_PLANS) {
    for (const word of ['原因', '位置', '细节', '具体原因', '时间戳', '理由']) {
      const variant = plan.replace('原因', word)
      assert.equal(isDirectAnswer(variant), false, variant)
      assert.equal(reasonOf({ kind: 'question', text: variant }), 'plan_only', variant)
      variants++
    }
  }
  assert.ok(variants > 100, `only ${variants} variants were checked`)
})

test('#348 两轮审查样例对照表', () => {
  const usage = 'reference 是一段 Markdown 链接，原样贴进回复即可，界面会显示成文档卡片，实现见 `src/shared/reply-length.mjs`。'
  const question = text => ({ kind: 'question', text })
  const delivery = (spec, text = NARRATION) => ({ text, spec, toolCalls: 153 })
  for (const [name, input, expected] of [
    ['首轮 #345 过程流水', delivery(SAVE_SPEC), 'document_missing'],
    ['首轮 #345 计划', { text: PLAN, spec: SAVE_SPEC }, 'plan_only'],
    ['第 1 轮 记录退出码', { text: '先做一轮换序复测，记录退出码和耗时，再对比两轮数据，最后给你完整的分析报告和结论。' }, 'plan_only'],
    ['第 1 轮 记录时间戳', { text: '先做一轮换序复测，记录时间戳和耗时，再对比两轮数据，最后给你完整的分析报告和结论。' }, 'plan_only'],
    ['第 1 轮 询问用法', { ...question(usage), spec: 'save_document 返回的 reference 怎么用？只在回复里回答。' }, ''],
    ['第 1 轮 动词在工具名前', delivery('请将完整报告保存到知识库，必须使用 save_document。'), 'document_missing'],
    ['第 1 轮 分节流水', delivery(SAVE_SPEC, SECTIONED), 'document_missing'],
    ['第 1 轮 完整报告', delivery(SAVE_SPEC, REPORT), ''],
    ['第 1 轮 迁移顺序', question('先做数据库迁移，再启动服务，因为新版本启动时会直接读取迁移后的表结构，顺序反了会报错。'), ''],
    ['第 1 轮 核对计划', question('先核对数据库迁移的执行顺序，再看启动服务的日志，因为两边都有可能是这次报错的来源。'), 'plan_only'],
    ['第 2 轮 合入顺序', question('先合入再部署，因为部署脚本读取的是 main 的最新提交，顺序反过来会把旧版本再发一遍。'), ''],
    ['第 2 轮 定位原因', question('先做一轮性能测试，再定位每次点击后页面卡顿的原因，最后把详细数据和修复建议发给你。'), 'plan_only'],
    ['第 2 轮 定位位置', question('先做一轮性能测试，再定位每次点击后页面卡顿的位置，最后把详细数据和修复建议发给你。'), 'plan_only'],
    ['第 2 轮 定位时间戳', question('先做一轮性能测试，再定位每次点击后页面卡顿的时间戳，最后把详细数据和修复建议发给你。'), 'plan_only'],
    ['第 2 轮 完整的报告', delivery('用 save_document 把完整的报告写入知识库'), 'document_missing'],
    ['第 2 轮 完整的调研报告', delivery('用 save_document 把完整的调研报告写入知识库'), 'document_missing'],
  ]) assert.equal(reasonOf(input), expected, name)
})

test('#348 两条新提示在英文界面有译文', () => {
  writeLocale('en')
  try {
    for (const input of [{ text: PLAN }, { text: NARRATION, toolCalls: 9, spec: SAVE_SPEC }]) {
      const { hint } = judgeTextDeliverable({ kind: 'research', ...input })
      assert.doesNotMatch(kernelText(hint), /\p{Script=Han}/u)
    }
  } finally {
    writeLocale('zh')
  }
})

// Real session runtime, orchestrator and settlement; only the engine's replies are scripted.
async function scriptedEngine(t) {
  const { root, defer } = tempDir(t, 'ic-k348-')
  const dataDir = join(root, 'data')
  const listeners = new Set()
  const turns = []
  const events = []
  const adapter = {
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession({ sessionId }) { return { sessionId } },
    async prompt(sessionId) {
      const turn = turns.shift()
      await turn.before?.()
      const { text, tools = 0 } = turn // read after `before`, which may produce the reference the reply cites
      const send = event => { for (const fn of listeners) fn({ sessionId, ...event }) }
      for (let i = 0; i < tools; i++) {
        send({ type: 'tool.started', callId: `${turns.length}-${i}`, name: 'read' })
        send({ type: 'tool.completed', callId: `${turns.length}-${i}`, result: { text: 'ok' } })
      }
      send({ type: 'text.delta', text })
      return { stopReason: 'end_turn' }
    },
    async cancel() {},
  }
  const adapters = new Map([['hermes', adapter]])
  const log = { info() {}, warn() {}, error() {} }
  let core = null
  const forwarder = createRuntimeEventForwarder(() => core)
  const runtime = createSessionRuntime({ dataDir, adapters, defaultAgent: 'hermes', emitPluginEvent: forwarder.emit, log })
  defer(() => runtime.close())
  core = createCoreEngine({
    dataDir, workspaceDir: root, runtime, adapters, defaultHarness: 'hermes-acp', log,
    emitEvent: (type, payload) => events.push([type, payload]),
  })
  defer(async () => { await forwarder.drain(); core.dispose() })
  await core.startupRecovery
  const { db, orchestrator } = core
  const agent = db.saveAgent({ name: '调研员', role: 'builder', harness: 'hermes-acp' })
  const project = db.createProject({ name: '调研', autoDispatch: false })
  const topic = db.createTopic({ title: '跟进', projectId: project.id, autopilot: false })
  const create = async (kind, spec) => (await orchestrator.createTodo({
    projectId: project.id, topicId: topic.id, title: `${kind} 卡`, kind, spec, agentId: agent.id,
  })).todo.id
  // Run one turn and return the card once that turn has settled.
  const settle = async (todoId, turn, launch) => {
    turns.push(turn)
    const before = db.getTodo(todoId).timeline.length
    await launch()
    return waitUntil(() => {
      const card = db.getTodo(todoId)
      return card.phase === 'review' && card.timeline.slice(before).some(e => /判定|证据校验/.test(e.event)) && card
    }, { label: 'turn settled' })
  }
  const build = (todoId, turn) => settle(todoId, turn, () => orchestrator.startBuild({ todoId }))
  const message = (todoId, turn) => settle(todoId, turn, () => orchestrator.messageTodo({ todoId, note: '请补交正式报告', caller: 'chief' }))
  const wakes = todoId => events.filter(([type, p]) => type === 'core.wake' && (p.todoId ?? p.todo?.id) === todoId).map(([, p]) => p.trigger)
  return { core, db, orchestrator, create, build, message, wakes, forwarder }
}

test('#348 复现 #345：首轮流水与 message_todo 后的 94 字计划都被拦下，存好文档后放行', async t => {
  const { core, db, orchestrator, create, build, message, wakes, forwarder } = await scriptedEngine(t)
  const todoId = await create('research', SAVE_SPEC)
  const cards = db.listTodos({}).length

  const first = await build(todoId, { text: NARRATION, tools: 3 })
  assert.equal(first.deliverable.delivered, false)
  assert.equal(first.deliverable.reason, 'document_missing')
  assert.equal(first.deliverable.toolCalls, 3)
  await assert.rejects(() => orchestrator.completeTodo({ todoId, caller: 'chief' }), /充分性判定/)

  const second = await message(todoId, { text: PLAN })
  assert.equal(second.deliverable.delivered, false)
  assert.equal(second.deliverable.reason, 'plan_only')
  assert.equal(second.deliverable.toolCalls, 0)
  assert.equal(second.sessionId, first.sessionId, 'the follow-up stays in the original session')

  let saved = null
  const third = await message(todoId, {
    get text() { return `报告已保存\n${saved.data.reference}\n\n整体 100× 做不到，前端可提速 2–4 倍。` },
    tools: 1,
    before: async () => {
      saved = await core.tools.get('save_document').execute({ todo_id: todoId, title: '完整报告', content: REPORT })
      assert.ok(saved.ok, saved.error)
    },
  })
  assert.equal(third.deliverable.delivered, true, third.deliverable.hint)
  assert.equal(third.sessionId, first.sessionId)
  assert.equal(db.listTodos({}).length, cards, 'no replacement card is created')
  await forwarder.drain()
  assert.deepEqual(forwarder.failures, [])
  assert.deepEqual(wakes(todoId), ['deliverable_insufficient', 'deliverable_insufficient', 'build_completed'])
})

test('#348 文档证据以库内记录为准：引用不存在的文档不算，引用转交的文档算；普通问答不受影响', async t => {
  const { db, create, build, message } = await scriptedEngine(t)
  const todoId = await create('research', SAVE_SPEC)
  const cite = id => ({ text: `报告已保存，核心结论见文档第 5 节的判定表与路线图。\n${reference(id)}`, tools: 2 })
  assert.equal((await build(todoId, cite('doc-not-there'))).deliverable.reason, 'document_missing')
  // Saved elsewhere and handed over by hand: not linked to this card, but it exists and is cited.
  const other = db.saveDocument({ title: '转交的报告', content: REPORT, kind: 'report' })
  assert.equal((await message(todoId, cite(other.id))).deliverable.delivered, true)

  const lookups = t.mock.method(db, 'listDocumentsPage')
  const lookedUp = id => lookups.mock.calls.some(call => call.arguments[0]?.todoId === id)
  // Linked to the card but not cited in the reply: the document is there, so the hard stop does not apply.
  const linked = await create('research', SAVE_SPEC)
  db.saveDocument({ title: '本卡报告', content: REPORT, kind: 'report', todoId: linked })
  const uncited = await build(linked, { text: '报告已写完并存入知识库，核心结论是首屏可以从 1802 ms 降到 1064 ms，三轮采样结果一致。', tools: 2 })
  assert.equal(uncited.deliverable.delivered, true, uncited.deliverable.hint)
  assert.equal(lookedUp(linked), true)

  const question = await create('question', '选 A 还是 B？把结论写在回复里。')
  const answered = await build(question, { text: '建议选 B，因为它只改一个文件，回滚成本最低，而且不影响正在运行的任务卡。' })
  assert.equal(answered.deliverable.delivered, true, answered.deliverable.hint)
  assert.equal(answered.deliverable.toolCalls, 0)
  assert.equal(lookedUp(question), false, 'no document lookup when the spec does not order one')

  // The second review's two samples through the real settlement.
  const planned = await build(await create('question', '页面为什么卡顿？'), { text: CAUSE_PLANS[0] })
  assert.equal(planned.deliverable.reason, 'plan_only')
  const unsaved = await build(await create('research', '用 save_document 把完整的调研报告写入知识库'), { text: NARRATION, tools: 3 })
  assert.equal(unsaved.deliverable.reason, 'document_missing')
})

test('#348 任务书只是提到 save_document 与报告时，不要求存文档，直接回答照常交付', async t => {
  const { create, build } = await scriptedEngine(t)
  for (const spec of [
    '选 A 还是 B？把结果写在回复里，不使用 save_document 生成报告。',
    '对比 save_document 和直接贴报告的优缺点，把结果写在回复里',
  ]) {
    assert.equal(requiresSavedDocument(spec), false, spec)
    const card = await build(await create('question', spec), { text: '建议选 B，因为它只改 `src/core/db.mjs` 一个文件，回滚成本最低，而且不影响正在运行的任务卡。' })
    assert.equal(card.deliverable.delivered, true, `${spec} ${card.deliverable.hint}`)
    assert.equal(card.deliverable.toolCalls, 0)
  }
})
