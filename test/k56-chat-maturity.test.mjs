// @tier unit
// #56 frontend: context ring model (never a made-up 0), compaction summaries, ⌘⇧E / ⌘Enter keys, tool argument
// summaries and the static wiring of the ring button, panel, long-text editor and tool strip toggles.
import { zhSource } from './helpers/zh-source.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  applyToolDetailEvent,
  contextRingModel,
  describeCompactError,
  formatCompactFigure,
  matchesExpandComposerKey,
  matchesExpandedSendKey,
  ringDash,
  summarizeCompactResult,
  toolArgSummary,
} from '../frontend/src/lib/context-ring.js'
import { evaluateContextStatus } from '../frontend/src/lib/api.js'

const read = rel => zhSource(readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8'))

test('#56 ring model: used / window-only / unknown, warn at the threshold, never 0 for unknown', () => {
  const used = contextRingModel(evaluateContextStatus({ contextWindow: 200000, contextUsed: 170000, warnPercent: 80 }))
  assert.equal(used.mode, 'used')
  assert.equal(used.fraction, 0.85)
  assert.equal(used.warn, true)
  assert.equal(used.fullText, '85% · 170K/200K')
  assert.equal(used.shortText, '85% · 170K/200K')

  const below = contextRingModel(evaluateContextStatus({ contextWindow: 200000, contextUsed: 100000, warnPercent: 80 }))
  assert.equal(below.warn, false)
  const atEdge = contextRingModel(evaluateContextStatus({ contextWindow: 100000, contextUsed: 80000, warnPercent: 80 }))
  assert.equal(atEdge.warn, true, '≥80% turns the warning colour')

  const windowOnly = contextRingModel(evaluateContextStatus({ contextWindow: 200000, contextUsed: null, warnPercent: 80 }))
  assert.equal(windowOnly.mode, 'window')
  assert.equal(windowOnly.fraction, 0)
  assert.doesNotMatch(windowOnly.fullText, /\b0%/)
  assert.match(windowOnly.fullText, /已用未知/)

  const zero = contextRingModel(evaluateContextStatus({ contextWindow: 1000000, contextUsed: 0, warnPercent: 80 }))
  assert.equal(zero.mode, 'window', 'a reported 0 is "not reported", never shown as 0%')
  assert.doesNotMatch(zero.fullText, /0%/)
  assert.equal(formatCompactFigure({ percent: 0, contextUsed: 0 }), '未知')

  const unknown = contextRingModel(evaluateContextStatus({ contextWindow: null, contextUsed: null, warnPercent: 80 }))
  assert.equal(unknown.mode, 'unknown')
  assert.equal(unknown.fullText, '窗口未知')
  assert.doesNotMatch(unknown.fullText + unknown.shortText, /0/)
  // used reported but window unknown: still unknown, the used figure alone is not a percentage
  const usedNoWindow = contextRingModel(evaluateContextStatus({ contextWindow: null, contextUsed: 5000, warnPercent: 80 }))
  assert.equal(usedNoWindow.mode, 'unknown')
  assert.equal(contextRingModel(null).mode, 'unknown')
})

test('#56 ring geometry and compaction summaries', () => {
  const { circumference, offset } = ringDash(0.25, 10)
  assert.ok(Math.abs(circumference - 2 * Math.PI * 10) < 1e-9)
  assert.ok(Math.abs(offset - circumference * 0.75) < 1e-9)
  assert.equal(ringDash(2, 10).offset, 0)
  assert.equal(ringDash(NaN, 10).offset, ringDash(0, 10).circumference)

  assert.equal(formatCompactFigure({ percent: 85, contextUsed: 170000 }), '85%（170K）')
  assert.equal(formatCompactFigure({ percent: null, contextUsed: null }), '未知')
  const ok = summarizeCompactResult({ command: '/compress', durationMs: 41234, before: { percent: 85, contextUsed: 170000 }, after: { reported: true, percent: 10, contextUsed: 20000 } })
  assert.equal(ok, '压缩完成 · /compress · 耗时 41.2s · 85%（170K） → 10%（20K）')
  const unreported = summarizeCompactResult({ command: '/compact', durationMs: 1000, before: { percent: 85, contextUsed: 170000 }, after: { reported: false, percent: null } })
  assert.match(unreported, /引擎未回报/)

  const err = describeCompactError(Object.assign(new Error('压缩超时：compactMs=300000'), { code: 'COMPACT_TIMEOUT' }))
  assert.deepEqual(err, { code: 'COMPACT_TIMEOUT', headline: '压缩超时', detail: '压缩超时：compactMs=300000' })
  assert.equal(describeCompactError(new Error('x')).headline, '压缩请求失败')
})

test('#56 keys: ⌘⇧E / Ctrl+Shift+E toggles the editor; ⌘Enter sends from it; plain Enter does not', () => {
  assert.equal(matchesExpandComposerKey({ key: 'E', metaKey: true, shiftKey: true }), true)
  assert.equal(matchesExpandComposerKey({ key: 'e', ctrlKey: true, shiftKey: true }), true)
  assert.equal(matchesExpandComposerKey({ key: 'Dead', code: 'KeyE', metaKey: true, shiftKey: true }), true)
  assert.equal(matchesExpandComposerKey({ key: 'e', metaKey: true }), false)
  assert.equal(matchesExpandComposerKey({ key: 'e', shiftKey: true }), false)
  assert.equal(matchesExpandComposerKey({ key: 'e', metaKey: true, shiftKey: true, altKey: true }), false)
  assert.equal(matchesExpandedSendKey({ key: 'Enter', metaKey: true }), true)
  assert.equal(matchesExpandedSendKey({ key: 'Enter', ctrlKey: true }), true)
  assert.equal(matchesExpandedSendKey({ key: 'Enter' }), false)
  assert.equal(matchesExpandedSendKey({ key: 'Enter', metaKey: true, shiftKey: true }), false, '⌘⇧Enter stays the board-expand key')
})

test('#56 tool summaries: first argument line; details folded from the session stream by call id', () => {
  assert.equal(toolArgSummary({ command: 'ls -la\nsecond line' }), 'command: ls -la')
  assert.equal(toolArgSummary('  \n  first\nsecond'), 'first')
  assert.equal(toolArgSummary({ nested: { a: 1 } }), '{"nested":{"a":1}}')
  assert.equal(toolArgSummary({}), '')
  assert.equal(toolArgSummary(undefined), '')
  assert.ok(toolArgSummary({ q: 'x'.repeat(200) }, 20).length <= 20)

  let m = {}
  m = applyToolDetailEvent(m, { event: 'tool.started', call_id: 'c1', name: 'read_file', input: { path: 'a.md' } })
  m = applyToolDetailEvent(m, { event: 'tool.completed', call_id: 'c1', result: 'ok' })
  m = applyToolDetailEvent(m, { event: 'tool.failed', call_id: 'c2', error: 'boom' })
  m = applyToolDetailEvent(m, { event: 'message.delta', text: 'x' })
  assert.deepEqual(m, { c1: { input: { path: 'a.md' }, result: 'ok' }, c2: { error: 'boom' } })
})

test('#56 wiring: ring button keeps the #40 testid, panel calls the real RPC, editor and tool strip toggles exist', () => {
  const wb = read('frontend/src/components/WorkbenchView.jsx')
  const cs = read('frontend/src/components/ChatStream.jsx')
  const css = read('frontend/src/styles/app.css')
  assert.match(wb, /data-testid="topic-context-window"[\s\S]{0,900}onClick=\{toggleCtxPanel\}/)
  assert.match(wb, /<ContextRing model=\{ringModel\} \/>/)
  assert.match(wb, /rpc\('compact-topic-session', \{ topicId, dryRun: true \}\)/)
  assert.match(wb, /rpc\('compact-topic-session', \{ topicId \}\)/)
  assert.match(wb, /data-testid="btn-compact-now"/)
  assert.match(wb, /data-testid="btn-ctx-new-topic"/)
  assert.match(wb, /data-testid="chat-composer-top"[\s\S]*data-testid="btn-composer-expand"[\s\S]*data-testid="chat-composer-input"/)
  assert.match(wb, /data-testid="composer-expand"/)
  assert.match(wb, /composerExpanded \? <Minimize2 size=\{14\} \/> : <Maximize2 size=\{14\} \/>/)
  assert.match(wb, /data-expanded=\{composerExpanded \? 'true' : 'false'\}/)
  assert.doesNotMatch(wb, /ic-composer-expand-backdrop/, 'composer expands inline instead of opening a modal')
  assert.match(wb, /setInput\(''\)\n\s+setComposerExpanded\(false\)/, 'a sent message folds the editor back')
  assert.doesNotMatch(wb, /compact-topic-session[^\n]*auto/i)
  for (const id of ['tool-strip', 'tool-strip-more', 'tool-strip-less', 'tool-pill', 'live-run-toggle', 'live-run-summary', 'msg-expand-toggle', 'msg-clamp']) {
    assert.match(cs, new RegExp(`data-testid="${id}"`), `${id} kept`)
  }
  assert.match(cs, /data-testid="tool-strip-all"/)
  assert.match(cs, /data-testid="tool-detail"/)
  assert.match(cs, /'全部折叠' : '全部展开'/)
  // #56 block sits before #81, which stays the last block of app.css.
  const i56 = css.indexOf('#56 对话区')
  const i81 = css.indexOf('#81 Mobile touch targets')
  assert.ok(i56 > 0 && i81 > i56)
  const block = css.slice(i56, i81)
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(/, 'colours are tokens only')
})
