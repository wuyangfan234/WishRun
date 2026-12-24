// @tier unit
// #68 front end: expand / collapse state machine (double-click guard), the source shape that makes a transition
// possible at all (no conditional unmount, no max-height px↔undefined toggle), the model capsule as a real button
// opening the picker, picker grouping / search / marks, and the CSS block placement (#81 stays last).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  initialMotion,
  isMotionRunning,
  motionBounds,
  nextMotion,
  parseCssDurationMs,
} from '../frontend/src/lib/expand-motion.js'
import {
  buildModelPickerGroups,
  currentConfigIndex,
  describeModelSwitch,
  flattenPickerItems,
  movePickerIndex,
  resolveTopicModelView,
} from '../frontend/src/lib/model-picker.js'

import { filterPickerProviders, modelProviderLabel, providerChoices } from '../frontend/src/lib/model-providers.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(path.join(root, rel), 'utf8')

test('#68 motion: toggle → running → end settles; a second click mid-animation re-targets and the stale end is ignored', () => {
  let s = initialMotion(false)
  assert.deepEqual(s, { phase: 'collapsed', token: 0 })
  s = nextMotion(s, { type: 'toggle', open: true })
  assert.equal(s.phase, 'expanding')
  assert.ok(isMotionRunning(s))
  const firstToken = s.token
  // second click before transitionend
  s = nextMotion(s, { type: 'toggle', open: false })
  assert.equal(s.phase, 'collapsing')
  assert.notEqual(s.token, firstToken)
  // the first animation's transitionend arrives late: must not settle to "expanded"
  const afterStale = nextMotion(s, { type: 'end', token: firstToken })
  assert.equal(afterStale, s, 'stale end is a no-op')
  s = nextMotion(s, { type: 'end', token: s.token })
  assert.equal(s.phase, 'collapsed')
  assert.ok(!isMotionRunning(s))
  // toggling to the phase it already rests in does not start an animation
  assert.equal(nextMotion(s, { type: 'toggle', open: false }), s)
  // reduced motion path
  s = nextMotion(s, { type: 'instant', open: true })
  assert.equal(s.phase, 'expanded')
})

test('#68 motion: bounds start from the current rendered height (mid-animation) and end at scrollHeight / clamp', () => {
  assert.deepEqual(motionBounds({ open: true, currentPx: 248, naturalPx: 900, collapsedPx: 248 }), { from: 248, to: 900 })
  assert.deepEqual(motionBounds({ open: false, currentPx: 612.5, naturalPx: 900, collapsedPx: 248 }), { from: 612.5, to: 248 })
  assert.deepEqual(motionBounds({ open: false, currentPx: 300, naturalPx: 300, collapsedPx: 0 }), { from: 300, to: 0 })
  assert.equal(parseCssDurationMs('0.2s'), 200)
  assert.equal(parseCssDurationMs('200ms, 0.01ms'), 200)
  assert.equal(parseCssDurationMs('1e-05s'), 200, 'unparsable → fallback')
  assert.equal(parseCssDurationMs('0.01ms'), 0.01)
})

test('#68 source: live body is always mounted, clamp height is not toggled px↔undefined, collapse anchor + scrollIntoView kept', () => {
  const src = read('frontend/src/components/ChatStream.jsx')
  assert.doesNotMatch(src, /\{!collapsed && \(/, 'no conditional unmount of the live body')
  assert.doesNotMatch(src, /style=\{clamped \? \{ maxHeight/, 'no max-height toggle in render')
  assert.match(src, /useHeightMotion\(bodyRef, \{ open: !collapsed, collapsedPx: 0 \}\)/)
  assert.match(src, /useHeightMotion\(boxRef, \{ open: expanded, active: isLong, collapsedPx: MESSAGE_CLAMP_PX/)
  assert.match(src, /aria-expanded=\{!collapsed\}/)
  assert.match(src, /aria-controls=\{bodyId\}/)
  assert.match(src, /data-testid="live-run-toggle"/)
  assert.match(src, /prefers-reduced-motion: reduce/)
  assert.match(src, /transitionend/)
  // AssistantMessage.toggle keeps the pre-#68 scrollIntoView after collapsing
  assert.match(src, /raf\(\(\) => actionsRef\.current\?\.scrollIntoView\?\.\(\{ block: 'nearest' \}\)\)/)
})

test('#68 source: the model capsule is a button opening the picker (testid and classes kept)', () => {
  const wb = read('frontend/src/components/WorkbenchView.jsx')
  const i = wb.indexOf('data-testid="topic-model-capsule"')
  assert.ok(i > 0)
  const open = wb.lastIndexOf('<', i)
  assert.match(wb.slice(open, i), /^<button[\s\S]*type="button"[\s\S]*className=\{`ic-composer-capsule ic-composer-model/)
  assert.match(wb.slice(open, i), /aria-haspopup="dialog"/)
  assert.match(wb.slice(open, i), /onClick=\{toggleModelPicker\}/)
  assert.match(wb, /rpc\('set-topic-model', \{ topicId: modelTopicId, configId: item\.id \}\)/)
  assert.match(wb, /rpc\('get-model-catalog', \{\}\)/)
  const picker = read('frontend/src/components/ModelPicker.jsx')
  assert.match(picker, /e\.key === 'Escape'/)
  assert.match(picker, /e\.key === 'ArrowDown' \|\| e\.key === 'ArrowUp'/)
  assert.match(picker, /e\.key === 'Tab'/)
  assert.match(picker, /role="listbox"/)
  assert.match(picker, /data-testid="model-picker-running-hint"/)
})

const agent = {
  modelConfigs: [
    { id: 'cfg-a', harness: 'hermes-acp', model: 'acme:factory/claude-opus-5', effort: 'high' },
    { id: 'cfg-b', harness: 'hermes-acp', model: 'p1:glm-5', effort: 'low' },
    { id: 'cfg-c', harness: 'codex-acp', model: 'gpt-5.5', effort: 'medium' },
  ],
}

test('#48 picker: current preset leads its group without changing roles or cross-engine pending marks', () => {
  const groups = buildModelPickerGroups({ agent, activeConfigId: 'cfg-b', pendingConfigId: 'cfg-c' })
  assert.deepEqual(groups.map(g => g.harness), ['hermes-acp', 'codex-acp'])
  const items = flattenPickerItems(groups)
  assert.deepEqual(items.map(i => i.id), ['cfg-b', 'cfg-a', 'cfg-c'])
  assert.deepEqual(items.map(i => i.isCurrent), [true, false, false])
  assert.equal(items[0].role, '备选 #1')
  assert.equal(items[1].short, 'claude-opus-5')
  assert.equal(items[1].role, '首选')
  assert.equal(items[2].role, '备选 #2')
  assert.equal(items[2].isPending, true)
  assert.equal(items[2].otherEngine, true)
  assert.equal(items[0].otherEngine, false)
})

test('#48 picker: empty and unselected lists keep config and discovery order', () => {
  assert.deepEqual(buildModelPickerGroups(), [])
  const catalogModels = ['z', 'a'].map(id => ({ id, harness: 'hermes-acp' }))
  const catalog = flattenPickerItems(buildModelPickerGroups({ catalogModels }))
  assert.deepEqual(catalog.map(i => i.fullModel), ['z', 'a'])
  assert.ok(catalog.every(i => !i.isCurrent && !i.isPending))
  assert.equal(currentConfigIndex(agent.modelConfigs, 'cfg-gone'), 0)
  const items = flattenPickerItems(buildModelPickerGroups({ agent, catalogModels, activeConfigId: '' }))
  assert.deepEqual(items.map(i => i.id), ['cfg-a', 'cfg-b', 'catalog:hermes-acp:z', 'catalog:hermes-acp:a', 'cfg-c'])
  assert.equal(items[0].isCurrent, true)
})

test('#48 picker: current catalog model and pending model lead their engine, including after search', () => {
  const activeConfigId = 'catalog:codex-acp:gpt-6:high'
  const pendingConfigId = 'catalog:codex-acp:gpt-4'
  const options = {
    agent, activeConfigId, pendingConfigId,
    catalogModels: [
      { harness: 'claude-acp', id: 'claude-sonnet' },
      ...['gpt-5', 'gpt-4', 'gpt-6', 'gpt-3'].map(id => ({ harness: 'codex-acp', id })),
    ],
  }
  for (const query of ['', 'acp', 'gpt']) {
    const groups = buildModelPickerGroups({ ...options, query })
    assert.deepEqual(groups.map(g => g.harness), query === 'gpt' ? ['codex-acp'] : ['codex-acp', 'hermes-acp', 'claude-acp'])
    const { items } = groups[0]
    assert.deepEqual(items.map(i => i.id), [activeConfigId, pendingConfigId, 'cfg-c', 'catalog:codex-acp:gpt-5', 'catalog:codex-acp:gpt-3'])
    assert.equal(items[0].isCurrent, true)
    assert.equal(items[1].isPending, true)
  }
  const filtered = buildModelPickerGroups({ ...options, query: '5' })
  assert.deepEqual(flattenPickerItems(filtered).map(i => i.id), ['cfg-a', 'cfg-b', 'cfg-c', 'catalog:codex-acp:gpt-5'])
})

test('#68 picker: search matches model / engine / effort words, keyboard index wraps', () => {
  assert.deepEqual(flattenPickerItems(buildModelPickerGroups({ agent, query: 'glm' })).map(i => i.id), ['cfg-b'])
  assert.deepEqual(flattenPickerItems(buildModelPickerGroups({ agent, query: 'codex' })).map(i => i.id), ['cfg-c'])
  assert.deepEqual(flattenPickerItems(buildModelPickerGroups({ agent, query: 'hermes high' })).map(i => i.id), ['cfg-a'])
  assert.deepEqual(buildModelPickerGroups({ agent, query: 'nothing-like-this' }), [])
  assert.equal(movePickerIndex(-1, 1, 3), 0)
  assert.equal(movePickerIndex(-1, -1, 3), 2)
  assert.equal(movePickerIndex(2, 1, 3), 0)
  assert.equal(movePickerIndex(0, -1, 3), 2)
  assert.equal(movePickerIndex(0, 1, 0), -1)
})

test('#68 picker: toast says when the switch applies', () => {
  const item = { short: 'glm-5', effort: 'low' }
  assert.equal(describeModelSwitch({ changed: true, running: false }, item), '已切换为 glm-5 · low，下一条消息生效')
  assert.equal(describeModelSwitch({ changed: true, running: true }, item), '已切换为 glm-5 · low：本轮运行不受影响，下一轮生效')
  assert.match(describeModelSwitch({ changed: true, running: false, freshSessionNext: true }, item), /新开会话/)
  assert.equal(describeModelSwitch({ changed: false }, { ...item, effort: '' }), '已经是 glm-5 · default')
  assert.equal(describeModelSwitch({ changed: false }, item), '已经是 glm-5 · low')
})

test('#68 css: block sits before #81, uses --motion-normal, reduced-motion drops transitions, no colour literals', () => {
  const css = read('frontend/src/styles/app.css')
  const a = css.indexOf('#68 Expand / collapse height transitions')
  const b = css.indexOf('#81 Mobile touch targets & composer')
  assert.ok(a > 0 && b > a, '#68 block before #81')
  const block = css.slice(a, b)
  assert.match(block, /\.ic-msg-clamp \{\s*transition: max-height var\(--motion-normal\)/)
  assert.match(block, /\.ic-live-body-wrap \{[\s\S]*?transition: max-height var\(--motion-normal\)/)
  assert.match(block, /\.ic-msg-fade\.is-hidden \{\s*opacity: 0;/)
  assert.match(block, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*\.ic-live-body-wrap \{\s*transition: none;/)
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(/, 'tokens only')
})

test('#68 capsule view: pending shown whenever it differs from the current config (running or not), never when equal', () => {
  const ms = { configId: 'cfg-a', actualModelId: 'acme:factory/claude-opus-5', pendingSelection: { configId: 'cfg-b' } }
  // running: current A, → glm-5
  let v = resolveTopicModelView({ agent, topic: { running: true, activeConfigId: 'cfg-b', modelState: ms } })
  assert.deepEqual([v.currentConfigId, v.label, v.pendingConfigId, v.pendingShort], ['cfg-a', 'claude-opus-5', 'cfg-b', 'glm-5'])
  // the review's bug state: idle but pending still set → still shown (the old running gate hid it)
  v = resolveTopicModelView({ agent, topic: { running: false, activeConfigId: 'cfg-b', modelState: ms } })
  assert.equal(v.pendingShort, 'glm-5')
  // pending equal to current → no hint
  v = resolveTopicModelView({ agent, topic: { running: true, activeConfigId: 'cfg-a', modelState: { ...ms, pendingSelection: { configId: 'cfg-a' } } } })
  assert.deepEqual([v.pendingConfigId, v.pendingShort], ['', ''])
  // after the backend settled (what get-state returns after refresh): capsule = new model, no hint, check = same id
  const settled = { running: false, activeConfigId: 'cfg-b', modelState: { configId: 'cfg-b', requestedModel: 'p1:glm-5', actualModelId: 'p1:glm-5', actualModelSource: 'user-selection' } }
  v = resolveTopicModelView({ agent, topic: settled })
  assert.deepEqual([v.currentConfigId, v.label, v.pendingShort], ['cfg-b', 'glm-5', ''])
  const checked = flattenPickerItems(buildModelPickerGroups({ agent, activeConfigId: v.currentConfigId, pendingConfigId: v.pendingConfigId })).filter(i => i.isCurrent).map(i => i.id)
  assert.deepEqual(checked, ['cfg-b'], 'picker check mark = capsule config')
  // label comes from the config, not from a lone actualModelId
  v = resolveTopicModelView({ agent, topic: { activeConfigId: 'cfg-c', modelState: { configId: 'cfg-c', actualModelId: 'something-else' } } })
  assert.equal(v.label, 'gpt-5.5')
  // config without a model (engine default) falls back to the engine's report
  v = resolveTopicModelView({ agent: { modelConfigs: [{ id: 'cfg-d', harness: 'hermes-acp', model: '' }] }, topic: { modelState: { configId: 'cfg-d', actualModelId: 'custom:qwen:qwen4-max-preview' } } })
  assert.equal(v.label, 'qwen4-max-preview')
})

test('#68 source: the composer no longer gates the pending hint on topic.running', () => {
  const wb = read('frontend/src/components/WorkbenchView.jsx')
  assert.doesNotMatch(wb, /activeTopic\?\.running \? \(activeTopic\?\.modelState\?\.pendingSelection/)
  assert.match(wb, /resolveTopicModelView\(\{ agent: chiefAgent, topic: activeTopic, catalogModels: modelCatalog\?\.models \}\)/)
  assert.match(wb, /const pickerCurrentConfigId = topicModelView\.currentConfigId/)
})

test('provider-first model selection groups across engines without rewriting IDs, presets or the next turn', () => {
  const opts = {
    agent: { modelConfigs: [{ id: 'preset', model: 'qwen4', provider: 'Qwen', harness: 'hermes-acp' }] },
    activeConfigId: 'preset',
    pendingConfigId: 'catalog:opencode-acp:openai/gpt-6',
    harnesses: [{ id: 'codex-acp', vendor: 'openai' }],
    catalogModels: [
      { id: 'custom:qwen:qwen4-flash', provider: 'custom', harness: 'hermes-acp' },
      { id: 'custom:openai/gpt-6', provider: 'custom', harness: 'hermes-acp' },
      { id: 'gpt-6', harness: 'codex-acp' },
      { id: 'openai/gpt-6', harness: 'opencode-acp' },
      { id: '["deepseek-official","v4"]', harness: 'dsh-acp' },
    ],
  }
  const groups = buildModelPickerGroups(opts)
  const choices = providerChoices(flattenPickerItems(groups))
  assert.deepEqual(Object.fromEntries(choices.map(c => [c.key, c.count])), { openai: 3, qwen: 2, 'deepseek api': 1 })
  const rows = flattenPickerItems(filterPickerProviders(groups, 'openai'))
  assert.equal(rows.find(c => c.isPending).fullModel, 'openai/gpt-6')
  assert.equal(rows.find(c => c.harness === 'codex-acp').provider, '')
  assert.equal(rows.find(c => c.provider === 'custom').fullModel, 'custom:openai/gpt-6')
  const presets = buildModelPickerGroups({ ...opts, query: 'qwen 首选' })
  assert.equal(flattenPickerItems(presets)[0].isCurrent, true)
  assert.equal(filterPickerProviders(presets, 'openai').length, 0)
  assert.equal(filterPickerProviders(groups, ''), groups)
  assert.equal(modelProviderLabel({ id: 'custom:cloud:model', provider: 'stale' }), 'cloud')
  assert.equal(modelProviderLabel({ id: '["broken' }, 'fallback'), 'fallback')
})
