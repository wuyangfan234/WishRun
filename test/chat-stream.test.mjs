// @tier unit
// #34 Chief stream helpers: tool strip window, live run reducer, reply duration, summary line.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  MESSAGE_CLAMP_PX,
  TOOL_STRIP_LIMIT,
  applyStreamEvent,
  createLiveCursor,
  emptyLiveStream,
  fitToolStrip,
  formatDuration,
  resolveReplyDuration,
  shortToolName,
  splitToolStrip,
  summarizeLiveRun,
} from '../frontend/src/lib/chat-stream.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('formatDuration renders 9s / 1m 9s / 1h 2m and rejects unknown input', () => {
  assert.equal(formatDuration(9_400), '9s')
  assert.equal(formatDuration(69_000), '1m 9s')
  assert.equal(formatDuration(3_720_000), '1h 2m')
  assert.equal(formatDuration(0), '0s')
  assert.equal(formatDuration(-1), '')
  assert.equal(formatDuration(NaN), '')
  assert.equal(formatDuration(undefined), '')
})

test('shortToolName strips the mcp__<server>__ prefix only', () => {
  assert.equal(shortToolName('mcp__editor_infinite_code_xxx__list_projects'), 'list_projects')
  assert.equal(shortToolName('mcp__a__b__c'), 'c')
  assert.equal(shortToolName('read_file'), 'read_file')
  assert.equal(shortToolName('mcp__broken'), 'mcp__broken')
  assert.equal(shortToolName(''), 'tool')
})

test('splitToolStrip keeps the last 6 inline and counts the rest as +N', () => {
  const tools = Array.from({ length: 12 }, (_, i) => ({ id: `t${i}`, name: `n${i}`, status: 'done' }))
  const { visible, hiddenCount } = splitToolStrip(tools)
  assert.equal(TOOL_STRIP_LIMIT, 6)
  assert.equal(visible.length, 6)
  assert.equal(hiddenCount, 6)
  assert.deepEqual(visible.map(t => t.id), ['t6', 't7', 't8', 't9', 't10', 't11'])
  const all = splitToolStrip(tools, { expanded: true })
  assert.equal(all.visible.length, 12)
  assert.equal(all.hiddenCount, 0)
  assert.equal(splitToolStrip(tools.slice(0, 6)).hiddenCount, 0)
  assert.equal(splitToolStrip(null).visible.length, 0)
})

test('fitToolStrip keeps the newest pills that fit one row, reserving room for +N', () => {
  // widths oldest -> newest, gap 5, "+N" 40
  assert.equal(fitToolStrip([100, 100, 100, 100, 100, 100], 1000, { total: 6 }), 6)
  assert.equal(fitToolStrip([100, 100, 100, 100, 100, 100], 1000, { total: 12 }), 6)
  // 300px: 2 pills (205) + gap + 40 = 250 fits; 3 pills (310) does not
  assert.equal(fitToolStrip([100, 100, 100, 100, 100, 100], 300, { total: 12 }), 2)
  // all 3 fit exactly without +N
  assert.equal(fitToolStrip([100, 100, 100], 310, { total: 3 }), 3)
  // never below one pill, even if the newest alone overflows
  assert.equal(fitToolStrip([500], 200, { total: 9 }), 1)
  assert.equal(fitToolStrip([], 200), 0)
  assert.equal(fitToolStrip([80, 80], 0, { total: 2 }), 2, 'unmeasured container: no trimming')
})

test('applyStreamEvent folds real session SSE frames (message.delta, tool.*, run.*)', () => {
  let s = emptyLiveStream()
  const step = (evt, now) => {
    const out = applyStreamEvent(s, evt, now)
    s = out.state
    return out.timing
  }
  assert.equal(step({ event: 'resumed', isWorking: false }, 1), null)
  assert.equal(s.running, false)
  step({ event: 'run.started', run_id: 'r1' }, 1_000)
  assert.equal(s.running, true)
  assert.equal(s.startedAt, 1_000)
  // The kernel's connect stream sends text as `message.delta`; the old UI only listened for text.delta.
  step({ event: 'message.delta', run_id: 'r1', text: 'Hel' }, 1_100)
  step({ event: 'message.delta', run_id: 'r1', text: 'lo' }, 1_200)
  assert.equal(s.text, 'Hello')
  step({ event: 'tool.started', run_id: 'r1', call_id: 'c1', name: 'mcp__x__list_projects' }, 1_300)
  step({ event: 'tool.started', run_id: 'r1', call_id: 'c2', name: 'read_file' }, 1_400)
  step({ event: 'tool.completed', run_id: 'r1', call_id: 'c1' }, 1_500)
  step({ event: 'tool.failed', run_id: 'r1', call_id: 'c2' }, 1_600)
  assert.deepEqual(s.tools.map(t => [t.id, t.status]), [['c1', 'done'], ['c2', 'failed']])
  const timing = step({ event: 'run.completed', run_id: 'r1' }, 70_000)
  assert.deepEqual(timing, { runId: 'r1', startedAt: 1_000, endedAt: 70_000 })
  assert.deepEqual(s, emptyLiveStream())
})

test('applyStreamEvent takes the run start from the resumed frame when joining mid-run', () => {
  const joined = applyStreamEvent(emptyLiveStream(), { event: 'resumed', isWorking: true, runStartedAt: 500 }, 9_000).state
  assert.equal(joined.running, true)
  assert.equal(joined.startedAt, 500)
  const withTool = applyStreamEvent(joined, { event: 'tool.started', run_id: 'r2', call_id: 'a', name: 'x' }, 9_100).state
  assert.equal(withTool.startedAt, 500)
  const ended = applyStreamEvent(withTool, { event: 'abort.completed', run_id: 'r2' }, 10_000)
  assert.deepEqual(ended.timing, { runId: 'r2', startedAt: 500, endedAt: 10_000 })
  // Unknown frames leave state untouched (same object, no re-render).
  assert.equal(applyStreamEvent(joined, { event: 'status.update' }, 1).state, joined)
})

test('resolveReplyDuration: meta > live timing > single-user-gap estimate; never guesses for queued bursts', () => {
  const msgs = [
    { id: 'u1', role: 'user', createdAt: 1_000 },
    { id: 'a1', role: 'assistant', runId: 'r1', createdAt: 70_000 },
    { id: 'u2', role: 'user', createdAt: 100_000 },
    { id: 'u3', role: 'user', createdAt: 101_000 },
    { id: 'a2', role: 'assistant', runId: 'r2', createdAt: 130_000 },
    { id: 'a3', role: 'assistant', runId: 'r3', createdAt: 150_000 },
    { id: 'a4', role: 'assistant', runId: 'r4', createdAt: 160_000, meta: { durationMs: 4_200 } },
  ]
  assert.deepEqual(resolveReplyDuration(msgs, 1, {}), { ms: 69_000, source: 'estimated' })
  assert.equal(formatDuration(resolveReplyDuration(msgs, 1, {}).ms), '1m 9s')
  assert.deepEqual(resolveReplyDuration(msgs, 1, { r1: { startedAt: 2_000, endedAt: 11_000 } }), { ms: 9_000, source: 'live' })
  assert.equal(resolveReplyDuration(msgs, 4, {}), null, 'queued burst: gap would include queue wait')
  assert.equal(resolveReplyDuration(msgs, 5, {}), null, 'previous message is not the prompt')
  assert.deepEqual(resolveReplyDuration(msgs, 6, {}), { ms: 4_200, source: 'meta' })
  assert.equal(resolveReplyDuration(msgs, 0, {}), null, 'user messages have no reply duration')
})

test('summarizeLiveRun is the one-line collapsed summary', () => {
  const tools = [{ status: 'done' }, { status: 'running' }, { status: 'failed' }]
  assert.equal(summarizeLiveRun({ running: true, tools, elapsedMs: 12_300 }), '正在运行 · 3 个工具 · 1 个失败 · 已用 12s')
  assert.equal(summarizeLiveRun({ running: true, tools: [], elapsedMs: NaN }), '正在运行 · 0 个工具 · 已用 —')
})

test('WorkbenchView renders tools via the strip and replies via the clamped AssistantMessage', () => {
  const view = readFileSync(path.join(root, 'frontend/src/components/WorkbenchView.jsx'), 'utf8')
  const parts = readFileSync(path.join(root, 'frontend/src/components/ChatStream.jsx'), 'utf8')
  const css = readFileSync(path.join(root, 'frontend/src/styles/app.css'), 'utf8')
  assert.doesNotMatch(view, /ic-tool-chip/, 'old one-block-per-tool chips are gone')
  assert.match(view, /<LiveRunBlock/)
  assert.match(view, /<AssistantMessage/)
  assert.match(parts, /splitToolStrip\(list\)\.visible/)
  assert.match(parts, /fitToolStrip\(widths, strip\.clientWidth/)
  assert.match(parts, /aria-expanded=\{!collapsed\}/)
  assert.equal(MESSAGE_CLAMP_PX, 248)
  // The action bar is a sibling of the bubble, never inside the clamped wrapper.
  const bubbleEnd = parts.indexOf('</ClampedBody>')
  const actionBar = parts.indexOf('className="ic-msg-actions"')
  assert.ok(bubbleEnd > 0 && actionBar > bubbleEnd)
  for (const cls of ['.ic-tool-strip', '.ic-tool-pill.is-running', '.ic-tool-pill.is-failed', '.ic-msg-clamp.is-clamped', '.ic-msg-fade', '.ic-msg-actions']) {
    assert.ok(css.includes(cls), `${cls} styled`)
  }
})

for (const event of ['message.delta', 'reasoning.delta', 'tool.started', 'tool.completed', 'tool.failed', 'status.update', 'run.started', 'resumed']) {
  test('已结束轮次忽略迟到的 ' + event + ' 且不影响下一轮', () => {
    const ended = new Set(['old', 'last'])
    const idle = emptyLiveStream()
    const frame = { event, run_id: 'old', text: '迟到', call_id: 'tool', status: 'working', snapshot: { runId: 'old', running: true } }
    const result = applyStreamEvent(idle, frame, 100, ended)
    assert.equal(result.state, idle)
    assert.equal(result.ignored, true)
    assert.equal(applyStreamEvent(idle, { event: 'message.delta', run_id: 'next', text: '新一轮' }, 101, ended).state.text, '新一轮')
  })
}

test('重连只能清发起时的轮次，旧全局快照和旧会话首帧都不能覆盖新轮次', t => {
  let now = 1
  t.mock.method(performance, 'now', () => now)
  let live
  const cursor = createLiveCursor(next => { live = next })
  const idle = { running: false, runId: '' }
  cursor.snapshot({ running: true, runId: 'first' }, { requestedAt: 1 }, 'topic')
  const reconnect = { requestedAt: 2, runId: cursor.getRunId() }
  now = 3
  cursor.snapshot({ running: true, runId: 'next', text: '新正文' }, { requestedAt: 3 }, 'session')
  assert.equal(cursor.snapshot(idle, { requestedAt: 2 }, 'topic'), false)
  assert.ok(cursor.frame({ event: 'resumed', snapshot: idle }, reconnect).ignored)
  // Even a clock tie must respect the captured owner.
  assert.ok(cursor.frame({ event: 'resumed', snapshot: idle }, { ...reconnect, requestedAt: 3 }).ignored)
  assert.equal(cursor.getRunId(), 'next')
  cursor.frame({ event: 'message.delta', run_id: 'next', text: '仍可见' })
  assert.equal(live.text, '新正文仍可见')
})

test('更新的权威快照能纠正推断的空闲，明确终态仍过滤迟到帧', t => {
  let now = 1
  t.mock.method(performance, 'now', () => now)
  let live
  const cursor = createLiveCursor(next => { live = next })
  const running = { running: true, runId: 'turn' }
  const resume = { event: 'resumed', snapshot: { running: false, runId: '' } }
  cursor.snapshot(running, { requestedAt: 1 }, 'topic')
  now = 3
  assert.equal(cursor.frame(resume, { runId: 'turn', requestedAt: 3 }).endedRunId, 'turn')
  assert.equal(live.running, false)
  assert.equal(cursor.snapshot(running, { requestedAt: 2 }, 'topic'), false)
  now = 4
  assert.equal(cursor.snapshot(running, { requestedAt: 4 }, 'topic'), true)
  assert.equal(live.running, true)
  cursor.snapshot(resume.snapshot, { runId: 'turn', requestedAt: 5 }, 'session')
  now = 6
  assert.equal(cursor.snapshot({ ...running, text: '重同步' }, { requestedAt: 6 }, 'session'), true)
  assert.equal(live.text, '重同步')
  cursor.frame({ event: 'run.completed', run_id: 'turn' })
  assert.equal(cursor.snapshot(running, { requestedAt: performance.now() + 1 }, 'session'), false)
  assert.equal(live.running, false)
})

test('复审 B 已确认后，旧连接与同刻的 A 启动无效，更新的启动可以接管', t => {
  t.mock.method(performance, 'now', () => 20)
  let live
  const cursor = createLiveCursor(next => { live = next })
  cursor.snapshot({ running: true, runId: 'B', text: '正文' }, { requestedAt: 20 }, 'session')
  const startA = { event: 'run.started', run_id: 'A' }
  for (const requestedAt of [10, 20]) {
    assert.ok(cursor.frame(startA, { requestedAt }).ignored)
    assert.equal(cursor.getRunId(), 'B')
  }
  cursor.frame({ event: 'run.completed', run_id: 'A' }, { requestedAt: 10 })
  cursor.frame({ event: 'message.delta', run_id: 'B', text: '继续' }, { requestedAt: 10 })
  assert.equal(live.text, '正文继续')
  cursor.frame(startA, { requestedAt: 21 })
  assert.equal(cursor.getRunId(), 'A', '被忽略的启动不能把 A 标为已结束')
})

test('#60 逆序回包：看到本轮前已发出的空闲请求不能结束本轮，后续增量不推迟首次可见时间', t => {
  let now = 30
  t.mock.method(performance, 'now', () => now)
  let live
  const cursor = createLiveCursor(next => { live = next })
  const idle = { running: false, runId: '' }
  // The request sent at 10 reached the server after the idle probe sent at 20.
  // It is the first response to arrive, at 30.
  cursor.snapshot({ running: true, runId: 'B' }, { requestedAt: 10 }, 'topic')
  now = 40
  assert.equal(cursor.snapshot(idle, { requestedAt: 20 }, 'topic'), false)
  assert.equal(cursor.snapshot(idle, { requestedAt: 30 }, 'topic'), false)
  cursor.frame({ event: 'message.delta', run_id: 'B', text: '仍在输出' })
  assert.equal(live.text, '仍在输出')
  assert.equal(cursor.snapshot(idle, { requestedAt: 35 }, 'topic'), true)
  assert.equal(live.running, false)
})
