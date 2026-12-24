// @tier unit
// #40 Workbench interaction alignment with the legacy plugin:
// - Two-tier composer card + AUTO moved to composer toolbar + human-readable model display names
// - Single-line 48px chat header aligned with board subtabs (removes .ic-chat-meta-row)
// - Consecutive system failure collapsing + wide chat column + table scroll chain + sans chat headings
// - Soft sidebar active indicator + deduplicated search trigger + bounded sidebar section scrolling
import { zhSource } from './helpers/zh-source.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  formatComposerContextLabel,
  formatModelDisplayName,
  groupTopicMessages,
  isAutomatedWakeMessage,
  isSystemFailureMessage,
  summarizeAutomatedWake,
} from '../frontend/src/lib/workbench-ui.js'
import { formatActiveModelLabel } from '../frontend/src/lib/api.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => zhSource(readFileSync(path.join(root, rel), 'utf8'))

test('formatModelDisplayName strips verbose routing prefixes while preserving readable model names and size tags', () => {
  assert.equal(formatModelDisplayName('custom:demo-gw:factory/claude-sonnet-4-5'), 'claude-sonnet-4-5')
  assert.equal(formatModelDisplayName('custom:demo-gw:factory/deepseek-v4.1-flash-1017'), 'deepseek-v4.1-flash-1017')
  assert.equal(formatModelDisplayName('custom:demo-gw:factory/gpt-5.3-codex'), 'gpt-5.3-codex')
  assert.equal(formatModelDisplayName('custom:openrouter/anthropic/claude-3.7-sonnet'), 'claude-3.7-sonnet')
  assert.equal(formatModelDisplayName('custom:demo:ctx-200k'), 'ctx-200k')
  assert.equal(formatModelDisplayName('openai/gpt-5.4'), 'gpt-5.4')
  assert.equal(formatModelDisplayName('anthropic:claude-opus-4-6'), 'claude-opus-4-6')
  assert.equal(formatModelDisplayName('qwen2.5:14b'), 'qwen2.5:14b')
  assert.equal(formatModelDisplayName('custom:ollama:qwen2.5:14b'), 'qwen2.5:14b')
  assert.equal(formatModelDisplayName('llama3.3:latest'), 'llama3.3:latest')
  assert.equal(formatModelDisplayName('no-window-model'), 'no-window-model')
  assert.equal(formatModelDisplayName(''), '')

  const labeled = formatActiveModelLabel(
    { actualModelId: 'custom:demo-gw:factory/claude-sonnet-4-5', contextWindow: 200000, contextUsed: 168000 },
    null,
    '',
  )
  assert.equal(labeled.displayName, 'claude-sonnet-4-5')
  assert.equal(labeled.model, 'claude-sonnet-4-5')
  assert.equal(labeled.fullModel, 'custom:demo-gw:factory/claude-sonnet-4-5')
})

test('isSystemFailureMessage and groupTopicMessages collapse consecutive >=2 system failures and keep single failures visible', () => {
  const messages = [
    { id: 'm0', role: 'user', content: '执行构建', createdAt: 1000 },
    { id: 'm1', role: 'system', content: '执行失败：上游 503', meta: { kind: 'run_failed', errorCode: 'UPSTREAM_503', remedy: '稍后重试' }, createdAt: 2000 },
    { id: 'm2', role: 'system', content: '模型故障（限流），自动切换至备用模型重试。', createdAt: 3000 },
    { id: 'm3', role: 'system', content: '执行失败：超时', meta: { error: 'timeout', errorCode: 'ACP_TIMEOUT' }, createdAt: 4000 },
    { id: 'm4', role: 'assistant', content: '已恢复并完成分析。', createdAt: 5000 },
    { id: 'm5', role: 'system', content: '执行失败：单条孤立错误', meta: { kind: 'run_failed', errorCode: 'ERR_ONCE' }, createdAt: 6000 },
    { id: 'm6', role: 'system', content: '提示：已自动保存简报。', createdAt: 7000 },
    { id: 'm7', role: 'system', content: '失败：第二次连续错误 A', createdAt: 8000 },
    { id: 'm8', role: 'system', content: '错误：第二次连续错误 B', createdAt: 9000 },
  ]

  assert.equal(isSystemFailureMessage(messages[0]), false)
  assert.equal(isSystemFailureMessage(messages[1]), true)
  assert.equal(isSystemFailureMessage(messages[2]), true)
  assert.equal(isSystemFailureMessage(messages[3]), true)
  assert.equal(isSystemFailureMessage(messages[4]), false)
  assert.equal(isSystemFailureMessage(messages[5]), true)
  assert.equal(isSystemFailureMessage(messages[6]), false, 'non-error system notice must not be classified as failure')
  assert.equal(isSystemFailureMessage(messages[7]), true)
  assert.equal(isSystemFailureMessage(messages[8]), true)

  const grouped = groupTopicMessages(messages)
  assert.equal(grouped.length, 6)
  assert.deepEqual(grouped.map(g => g.type), ['message', 'failure-group', 'message', 'message', 'message', 'failure-group'])

  // First failure group covers indices 1, 2, 3
  assert.equal(grouped[1].id, 'fail-group-m1')
  assert.deepEqual(grouped[1].items.map(it => [it.msg.id, it.index]), [['m1', 1], ['m2', 2], ['m3', 3]])
  assert.equal(grouped[1].latestErrorCode, 'ACP_TIMEOUT')

  // Assistant reply keeps original index 4
  assert.equal(grouped[2].msg.id, 'm4')
  assert.equal(grouped[2].index, 4)

  // Isolated failure stays unwrapped at index 5
  assert.equal(grouped[3].msg.id, 'm5')
  assert.equal(grouped[3].index, 5)

  // Normal system notice stays unwrapped at index 6
  assert.equal(grouped[4].msg.id, 'm6')
  assert.equal(grouped[4].index, 6)

  // Second failure group covers indices 7, 8
  assert.deepEqual(grouped[5].items.map(it => [it.msg.id, it.index]), [['m7', 7], ['m8', 8]])
})

test('formatComposerContextLabel formats used/known/unknown states concisely with full tooltip', () => {
  const used = formatComposerContextLabel({
    known: true,
    contextWindow: 200000,
    contextUsed: 168000,
    windowLabel: '200K',
    usedLabel: '168K',
    percent: 84,
    thresholdPercent: 80,
  })
  assert.equal(used.text, '84% · 200K')
  assert.equal(used.shortText, '84%')
  assert.match(used.title, /200,000/)
  assert.match(used.title, /168,000/)

  const knownOnly = formatComposerContextLabel({
    known: true,
    contextWindow: 200000,
    contextUsed: null,
    windowLabel: '200K',
    thresholdPercent: 80,
  })
  assert.equal(knownOnly.text, '200K')
  assert.equal(knownOnly.shortText, '200K')

  const unknown = formatComposerContextLabel({ known: false, contextWindow: null, contextUsed: null })
  assert.equal(unknown.text, '窗口 —')
  assert.match(unknown.title, /未知/)
})

test('isAutomatedWakeMessage & summarizeAutomatedWake render concise reminders and never misclassify human messages', () => {
  const todosById = new Map([
    ['td-122', { id: 'td-122', number: 122, title: '系统级任务中心' }],
    ['td-121', { id: 'td-121', number: 121, title: '前序任务' }],
  ])

  const gateWake = {
    id: 'w1',
    role: 'user',
    content: '[infinite-code 自动唤醒 | gate_failed]\n任务 #122 (td-122): 系统级任务中心\n门禁: Timed out after 120s\n\n请根据当前状态决定下一步动作。',
    meta: { automatedWake: true, trigger: 'gate_failed', todoId: 'td-122', expectedPhase: 'failed' },
  }
  assert.equal(isAutomatedWakeMessage(gateWake), true)
  const gateSum = summarizeAutomatedWake(gateWake, todosById)
  assert.equal(gateSum.text, '自动提醒 · #122 测试门禁未通过')
  assert.equal(gateSum.tone, 'warn')
  assert.equal(gateSum.trigger, 'gate_failed')

  // Legacy wake without meta.automatedWake still detected and parsed cleanly
  const legacyWake = {
    id: 'w2',
    role: 'user',
    content: '[infinite-code 自动唤醒 | merged]\n任务 #88 (td-88): 完成交付\n项目: Demo',
    meta: {},
  }
  assert.equal(isAutomatedWakeMessage(legacyWake), true)
  const legacySum = summarizeAutomatedWake(legacyWake)
  assert.equal(legacySum.text, '自动提醒 · #88 已合入主分支')
  assert.equal(legacySum.tone, 'success')

  // Schedule wake when AUTO is on (role=user) vs AUTO is off (role=system, must stay visible)
  const schedAutoOn = {
    id: 'w3',
    role: 'user',
    content: '定时推进：巡检未合入分支（计划 每天 09:00）',
    meta: { automatedWake: true, trigger: 'schedule', scheduleId: 'sch-1' },
  }
  assert.equal(isAutomatedWakeMessage(schedAutoOn), true)
  assert.equal(summarizeAutomatedWake(schedAutoOn).text, '自动提醒 · 定时推进')

  const schedAutoOff = {
    id: 'w4',
    role: 'system',
    content: '定时推进：巡检未合入分支\n话题未开 AUTO：已记下这次唤醒，等你处理，不会自动开跑。',
    meta: { automatedWake: true, trigger: 'schedule', kind: 'schedule_wake', queued: true },
  }
  assert.equal(isAutomatedWakeMessage(schedAutoOff), false, 'AUTO-off system notice must stay visible to the user')

  // Coalesced wakes in steering queue (no role field)
  const queuedCoalesced = {
    id: 'q1',
    text: '[infinite-code 自动唤醒 | build_completed]\n任务 #121 (td-121): A\n\n---\n[infinite-code 自动唤醒 | gate_failed]\n任务 #122 (td-122): B',
    meta: {
      automatedWake: true,
      coalesced: true,
      coalescedCount: 2,
      coalescedTodoIds: ['td-121', 'td-122'],
      entries: [
        { todoId: 'td-121', trigger: 'build_completed' },
        { todoId: 'td-122', trigger: 'gate_failed' },
      ],
    },
  }
  assert.equal(isAutomatedWakeMessage(queuedCoalesced), true)
  const qSum = summarizeAutomatedWake(queuedCoalesced, todosById)
  assert.equal(qSum.text, '自动提醒 · #121、#122 共 2 项更新')
  assert.equal(qSum.tone, 'warn')

  // Coalesced wakes for the same card
  const sameCardCoalesced = {
    id: 'q2',
    text: '[infinite-code 自动唤醒 | build_completed]\n任务 #122 (td-122): B\n\n---\n[infinite-code 自动唤醒 | merged]\n任务 #122 (td-122): B',
    meta: { automatedWake: true, coalesced: true, coalescedCount: 2, coalescedTodoIds: ['td-122'] },
  }
  assert.equal(summarizeAutomatedWake(sameCardCoalesced, todosById).text, '自动提醒 · #122 有 2 项更新')

  // Normal human message, attachment message, & quoted wake header must NOT be swallowed
  assert.equal(isAutomatedWakeMessage({ role: 'user', content: '帮我查一下 #122 门禁为什么超时' }), false)
  assert.equal(isAutomatedWakeMessage({ role: 'user', content: '为什么会出现 [infinite-code 自动唤醒 | gate_failed] 这个提示？' }), false)
  assert.equal(isAutomatedWakeMessage({ role: 'user', content: '[infinite-code 自动唤醒 | gate_failed]\n为什么这张卡报错了？' }), false, 'multi-line user question starting with wake header must not be swallowed')
  assert.equal(isAutomatedWakeMessage({
    role: 'user',
    content: '[infinite-code 自动唤醒 | gate_failed]\n任务 #122 (td-122): 附图提问',
    meta: { attachments: [{ id: 'att-1', url: '/api/attachments/att-1' }] },
  }), false, 'user message carrying attachments must never be hidden as wake notice')
  assert.equal(isAutomatedWakeMessage({ role: 'assistant', content: '[infinite-code 自动唤醒 | gate_failed]\n说明' }), false)

  // Anchored header/card parsing & pruned single-entry coalesced queue item
  const bodyQuoteWake = {
    id: 'w5',
    role: 'user',
    content: '[infinite-code 自动唤醒 | gate_failed]\n任务 #122 (td-122): 修复任务 #120 遗留问题\n说明里引用了 [infinite-code 自动唤醒 | merged]',
    meta: { automatedWake: true, trigger: 'gate_failed', todoId: 'td-122' },
  }
  const bodyQuoteSum = summarizeAutomatedWake(bodyQuoteWake, todosById)
  assert.equal(bodyQuoteSum.count, 1, 'inline quote of wake header must not inflate coalesced count')
  assert.deepEqual(bodyQuoteSum.cardTags, ['#122'], 'card number mentioned in title must not pollute cardTags')
  assert.equal(bodyQuoteSum.text, '自动提醒 · #122 测试门禁未通过')

  const prunedSingleCoalesced = {
    id: 'q3',
    text: '[infinite-code 自动唤醒 | gate_failed]\n任务 #122 (td-122): 单条剩余',
    meta: { automatedWake: true, coalesced: true, coalescedCount: 1, todoId: 'td-122', trigger: 'gate_failed' },
  }
  assert.equal(summarizeAutomatedWake(prunedSingleCoalesced, todosById).text, '自动提醒 · #122 测试门禁未通过')
})

test('WorkbenchView, Sidebar, App, and app.css enforce #40 layout, composer, header, sidebar, and contrast invariants', () => {
  const wb = read('frontend/src/components/WorkbenchView.jsx')
  const sb = read('frontend/src/components/Sidebar.jsx')
  const app = read('frontend/src/App.jsx')
  const css = read('frontend/src/styles/app.css')

  // 1. Two-tier composer with upload, @ mention, AUTO, model & context capsules, queue/stop/circular ArrowUp send
  assert.match(wb, /data-testid="chat-composer-box"/)
  assert.match(wb, /data-testid="chat-composer-input"/)
  assert.match(wb, /data-testid="chat-composer-bar"/)
  assert.match(wb, /data-testid="btn-chat-upload"/)
  assert.match(wb, /data-testid="btn-chat-mention"/)
  assert.match(wb, /data-testid="btn-toggle-auto"/)
  assert.match(wb, /data-testid="topic-model-capsule"/)
  assert.match(wb, /data-testid="topic-context-window"/)
  assert.match(wb, /data-ctx-mode="ring"/)
  assert.match(wb, /data-testid="btn-queue-send-chat"/)
  assert.match(wb, /data-testid="btn-stop-chat"/)
  assert.match(wb, /data-testid="btn-send-chat"/)
  assert.match(wb, /aria-label="发送"/)
  assert.match(wb, /title=\{executorId \? `发送给 \$\{executorName\}` : '发送指令给总管 \(Enter\)'\}/)
  assert.match(wb, /data-testid="topic-executor"[\s\S]*?<option value="">\{chiefName\}<\/option>[\s\S]*?agents\.map/)
  assert.match(wb, /<SendLaunchIcon\b/)
  assert.doesNotMatch(wb, /<Send\b/, 'circular brand launch icon replaces text Send button')

  // 2. AUTO moved out of top header into composer bar; .ic-chat-meta-row removed; unified 隐藏右侧 wording
  assert.doesNotMatch(wb, /ic-chat-meta-row/)
  assert.doesNotMatch(css, /\.ic-chat-meta-row/)
  const textareaIdx = wb.indexOf('data-testid="chat-composer-input"')
  const autoIdx = wb.indexOf('data-testid="btn-toggle-auto"')
  assert.ok(textareaIdx > 0 && autoIdx > textareaIdx, 'AUTO toggle must sit inside composer bar below textarea')
  assert.match(wb, /\/autopilot/)
  assert.match(wb, /data-testid="btn-toggle-brief"/)
  assert.doesNotMatch(wb, /隐藏面板/, 'right board hide label must be unified to 隐藏右侧')

  // 3. Consecutive failure group UI + sans chat headings + table width constraint chain
  assert.match(wb, /data-testid="failure-group"/)
  assert.match(wb, /data-testid="failure-group-toggle"/)
  assert.match(wb, /已隐藏 \$\{count\} 条失败记录/)

  const rule = sel => {
    const i = css.indexOf(`\n${sel} {`)
    assert.ok(i >= 0, `missing CSS rule ${sel}`)
    return css.slice(i, css.indexOf('}', i))
  }
  assert.match(rule('.ic-chat-header'), /height:\s*48px/)
  assert.match(rule('.ic-board-pane > .ic-subtabs'), /height:\s*48px/)
  assert.match(rule('.ic-workbench'), /clamp\(368px,\s*36%,\s*430px\)/)
  assert.match(rule('.ic-msg'), /min-width:\s*0/)
  assert.match(rule('.ic-msg-clamp'), /min-width:\s*0/)
  assert.match(rule('.ic-msg-clamp-inner'), /min-width:\s*0/)
  assert.match(rule('.ic-md-table-wrap'), /overflow-x:\s*auto/)
  assert.match(rule('.ic-msg-bubble .ic-md-h'), /font-family:\s*var\(--font-sans\)/)

  // Circular 28x28 send button + in-flow top model strip + ring-only circular context trigger
  const sendRule = rule('.ic-send-btn')
  assert.match(sendRule, /width:\s*28px/)
  assert.match(sendRule, /height:\s*28px/)
  assert.match(sendRule, /border-radius:\s*var\(--radius-full\)/)
  assert.match(wb, /data-testid="chat-composer-top"[\s\S]*data-testid="topic-model-capsule"[\s\S]*data-testid="btn-composer-expand"[\s\S]*data-testid="chat-composer-input"/)
  const expandIdx = wb.indexOf('data-testid="btn-composer-expand"')
  const barIdx = wb.indexOf('data-testid="chat-composer-bar"')
  assert.ok(expandIdx > 0 && barIdx > expandIdx, 'composer expand toggle must sit in top-right header above textarea, not inside bottom toolbar')
  assert.match(rule('.ic-composer-expand-btn'), /margin-left:\s*auto/)
  assert.match(wb, /data-testid="topic-wake-notice"/)
  assert.match(rule('.ic-wake-notice'), /align-items:\s*center/)
  const ctxRule = rule('.ic-composer-ctx')
  assert.match(ctxRule, /width:\s*26px/)
  assert.match(ctxRule, /height:\s*26px/)
  assert.match(ctxRule, /border-radius:\s*var\(--radius-full\)/)
  assert.doesNotMatch(wb, /className="ic-ctx-(?:full|short)"/)
  assert.match(rule('.ic-composer-tools'), /flex-wrap:\s*nowrap/)
  assert.match(rule('.ic-composer-meta'), /flex:\s*0 1 auto/)

  // 4. Soft sidebar active state (no bright --accent-block fill on sidebar items) + deduplicated search
  const navActive = rule('.ic-nav-item.active')
  assert.match(navActive, /background:\s*var\(--accent-soft\)/)
  assert.doesNotMatch(navActive, /var\(--accent-block\)/)
  assert.match(rule('.ic-nav-item.active::before'), /background:\s*var\(--accent-block-deep\)/)

  const sbRowActive = rule('.ic-sb-row.active')
  assert.match(sbRowActive, /background:\s*var\(--accent-soft\)/)
  assert.doesNotMatch(sbRowActive, /var\(--accent-block\)/)
  assert.match(rule('.ic-sb-row.active::before'), /background:\s*var\(--accent-block-deep\)/)

  // Deduplicated search: sidebar has no ⌘K button, topbar keeps clean 搜索工作区 without ellipsis
  assert.doesNotMatch(sb, /⌘K/)
  assert.match(app, /data-testid="topbar-search-trigger"/)
  assert.match(app, />搜索工作区</)
  assert.doesNotMatch(app, /搜索工作区…/)

  // Zero hardcoded color literals in app.css
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/)
  assert.doesNotMatch(css, /\brgba?\s*\(/)
})
