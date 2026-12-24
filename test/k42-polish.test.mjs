// @tier unit
// #42 polish: KB summarize keeps underscores + filters/sort, Markdown export, schedule presets,
// shortcut sheet key, IME guard, and the ConfirmDialog wiring on every irreversible delete.
// Pure helpers are imported directly; JSX wiring is checked by source assertions
// (rendered geometry is verified by evidence/k42-polish/render-probe.py).
import { zhSource } from './helpers/zh-source.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  filterDocuments,
  filterMemories,
  memoryCategoryOptions,
  memoryScopeKey,
  summarize,
} from '../frontend/src/lib/knowledge-view.js'
import {
  buildTodoMarkdown,
  canExportTodo,
  demoteHeadings,
  exportBody,
  exportFilename,
  titleSlug,
} from '../frontend/src/lib/markdown-export.js'
import { SCHEDULE_PRESETS, activePresetId } from '../frontend/src/lib/schedule-presets.js'
import { SHORTCUTS, matchesShortcutsKey } from '../frontend/src/lib/shortcuts.js'
import { imeGuardProps, installGlobalImeGuard, isImeComposing } from '../frontend/src/lib/ime.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => zhSource(readFileSync(path.join(root, rel), 'utf8'))

test('summarize keeps underscores in identifiers (acceptance_results / scope_id / HERMES_HOME)', () => {
  for (const id of ['acceptance_results', 'scope_id', 'HERMES_HOME', 'mcp_servers', '__init__']) {
    assert.equal(summarize(id), id)
  }
  assert.equal(summarize('设置 `HERMES_HOME` 与 **scope_id**'), '设置 HERMES_HOME 与 scope_id')
})

test('summarize strips paired emphasis and line markers only', () => {
  assert.equal(summarize('**粗** *斜* `码` ~~删~~'), '粗 斜 码 删')
  assert.equal(summarize('# 标题\n- 列表项\n> 引用\n1. 第一'), '标题 列表项 引用 第一')
  assert.equal(summarize('| a | b |\n|---|:---:|\n| x_y | 2 |'), 'a b x_y 2')
  assert.equal(summarize('a*b*c 与 2 * 3'), 'a*b*c 与 2 * 3')
  assert.equal(summarize('- [ ] 待办 [链接](http://x)'), '待办 链接')
  assert.equal(summarize('x'.repeat(10), 4), 'xxxx…')
})

test('summarize drops the title echoed at the top of the body', () => {
  assert.equal(summarize('# 引擎隔离\n\n用专用 profile', 200, { title: '引擎隔离' }), '用专用 profile')
  assert.equal(summarize('引擎隔离：用专用 profile', 200, { title: '引擎隔离' }), '用专用 profile')
  assert.equal(summarize('另起一段', 200, { title: '引擎隔离' }), '另起一段')
})

test('memory filters: status × category × scope × keyword, sorted by updatedAt', () => {
  const mems = [
    { id: 'a', status: 'approved', category: 'architecture', scope: 'project', title: 'A', content: 'scope_id', updatedAt: 3 },
    { id: 'b', status: 'pending', category: 'pitfall', scope: '', title: 'B', content: 'x', updatedAt: 1 },
    { id: 'c', status: 'approved', category: 'pitfall', scope: 'agent', title: 'C', content: 'y', updatedAt: 2 },
    { id: 'd', status: 'approved', category: 'decision', scope: 'global', title: 'D', content: 'z', updatedAt: 4 },
  ]
  assert.deepEqual(filterMemories(mems).map(m => m.id), ['d', 'a', 'c', 'b'])
  assert.deepEqual(filterMemories(mems, { sort: 'updated-asc' }).map(m => m.id), ['b', 'c', 'a', 'd'])
  assert.deepEqual(filterMemories(mems, { category: 'pitfall' }).map(m => m.id), ['c', 'b'])
  assert.deepEqual(filterMemories(mems, { scope: 'global' }).map(m => m.id), ['d', 'b'])
  assert.deepEqual(filterMemories(mems, { scope: 'project', status: 'approved' }).map(m => m.id), ['a'])
  assert.deepEqual(filterMemories(mems, { query: 'SCOPE_ID' }).map(m => m.id), ['a'])
  assert.equal(memoryScopeKey({ scope: 'weird' }), 'global')
  assert.deepEqual(memoryCategoryOptions(mems).map(o => o.value), ['', 'architecture', 'pitfall', 'decision'])
  assert.deepEqual(filterDocuments([{ id: 1, updatedAt: 1 }, { id: 2, updatedAt: 2 }]).map(d => d.id), [2, 1])
})

test('DocsMemoriesView uses the shared helpers and keeps list = summary, drawer = body', () => {
  const src = read('frontend/src/components/DocsMemoriesView.jsx')
  assert.doesNotMatch(src, /replace\(\/\[`\*_~\|\]\/g/, 'the global underscore-eating regex is gone')
  assert.match(src, /from '\.\.\/lib\/knowledge-view\.js'/)
  assert.match(src, /data-testid="kb-filter-category"/)
  assert.match(src, /data-testid="kb-filter-scope"/)
  assert.match(src, /data-testid="kb-sort"/)
  assert.match(src, /summarize\(m\.content, 200, \{ title: m\.title \}\)/)
  // Rows never render the Markdown body; only the drawer does.
  const listPart = src.slice(src.indexOf('data-testid="kb-memory-list"'), src.indexOf('Detail drawer'))
  assert.doesNotMatch(listPart, /<RichContent/)
})

test('Markdown export: filename, body choice, document shape', () => {
  assert.equal(exportFilename({ number: 42, title: '细节成熟度收口：抽屉排版/导出' }), '#42-细节成熟度收口-抽屉排版-导出.md')
  assert.equal(exportFilename({ title: '' }), '#x-任务卡.md')
  assert.equal(titleSlug('a'.repeat(80)).length, 32)
  const todo = {
    number: 7,
    title: '交付卡',
    phase: 'review',
    kind: 'docs',
    branchName: 'legacy/x',
    deliverable: { text: '## 结论\n\n`scope_id` 已修复' },
    buildChat: [{ role: 'assistant', text: '旧回复' }],
    review: { verdict: 'APPROVED', summary: '通过' },
    acceptance: ['一', { text: '二' }],
  }
  assert.equal(exportBody(todo).label, '交付正文')
  assert.equal(exportBody({ buildChat: [{ role: 'user', text: 'q' }, { role: 'assistant', text: '最新' }] }).text, '最新')
  assert.equal(canExportTodo({}), false)
  assert.equal(canExportTodo({ buildChat: [{ role: 'assistant', text: 'r' }] }), true)
  const md = buildTodoMarkdown(todo, { builderName: '主程', now: Date.UTC(2026, 11, 10, 1, 0) })
  assert.match(md, /^# #7 交付卡\n/)
  assert.match(md, /- \*\*主程\*\*：主程/)
  assert.match(md, /## 交付正文\n\n### 结论\n\n`scope_id` 已修复/)
  assert.equal(demoteHeadings('# a\n```\n# not heading\n```\n###### six'), '## a\n```\n# not heading\n```\n###### six')
  assert.match(md, /## 独立审查结论（APPROVED）\n\n通过/)
  assert.match(md, /## 验收清单（2）\n\n1\. 一\n2\. 二\n$/)
  assert.match(md, /导出时间\*\*：12\/10 09:00（北京时间）/)
})

test('schedule presets fill Beijing-time cadences and are recognised back', () => {
  assert.ok(SCHEDULE_PRESETS.length >= 3)
  for (const p of SCHEDULE_PRESETS) assert.equal(activePresetId(p), p.id)
  assert.equal(activePresetId({ frequency: 'daily', hour: '9', minute: '0', weekday: 3 }), 'daily-0900')
  assert.equal(activePresetId({ frequency: 'weekly', hour: 9, minute: 0, weekday: 1 }), 'weekly-mon-0900')
  assert.equal(activePresetId({ frequency: 'daily', hour: 9, minute: 30 }), '')
  const src = read('frontend/src/components/SchedulesView.jsx')
  assert.match(src, /data-testid="schedule-presets"/)
  // One primary CTA at a time: the page-head button only exists once rules exist.
  assert.match(src, /\{schedules\.length > 0 && \(\s*<button type="button" className="ic-btn primary" onClick=\{openCreate\}/)
  assert.match(src, /ic-schedules-empty/)
})

test('⌘/ shortcut sheet lists the real global shortcuts', () => {
  assert.equal(matchesShortcutsKey({ metaKey: true, key: '/' }), true)
  assert.equal(matchesShortcutsKey({ ctrlKey: true, code: 'Slash', key: '?' }), true)
  assert.equal(matchesShortcutsKey({ metaKey: true, altKey: true, key: '/' }), false)
  assert.equal(matchesShortcutsKey({ key: '/' }), false)
  const keys = SHORTCUTS.map(s => s.keys.join(''))
  assert.deepEqual(keys, ['⌘K', '⌘B', '⌘⌥B', '⌘⇧↵', 'Esc', '⌘/'])
  const app = read('frontend/src/App.jsx')
  assert.match(app, /matchesShortcutsKey\(e\)/)
  assert.match(app, /<ShortcutsDialog open=\{shortcutsOpen\}/)
  assert.match(app, /data-testid="topbar-shortcuts-trigger"/)
})

test('IME guard swallows the candidate-commit Enter but not a real Enter', () => {
  const mk = (over = {}) => {
    const calls = { prevented: 0, stopped: 0 }
    const el = { tagName: over.tag || 'INPUT', dataset: {} }
    return {
      calls,
      el,
      ev: { key: 'Enter', nativeEvent: { isComposing: false }, currentTarget: el, preventDefault: () => calls.prevented++, stopPropagation: () => calls.stopped++, ...over.ev },
    }
  }
  let passed = 0
  const props = imeGuardProps(() => passed++)
  // Chrome: isComposing during the commit Enter
  let c = mk({ ev: { nativeEvent: { isComposing: true } } })
  props.onKeyDown(c.ev)
  assert.deepEqual(c.calls, { prevented: 1, stopped: 1 })
  // Safari: compositionend just before the Enter keydown
  c = mk()
  props.onCompositionStart({ currentTarget: c.el })
  assert.equal(c.el.dataset.imeComposing, '1')
  props.onCompositionEnd({ currentTarget: c.el })
  props.onKeyDown(c.ev)
  assert.equal(c.calls.prevented, 1)
  // keyCode 229 in a textarea: no preventDefault (IME keeps its default), but stopped
  c = mk({ tag: 'TEXTAREA', ev: { keyCode: 229 } })
  props.onKeyDown(c.ev)
  assert.deepEqual(c.calls, { prevented: 0, stopped: 1 })
  assert.equal(passed, 0)
  // A plain Enter long after composition reaches the handler
  c = mk()
  c.el.dataset.imeEndedAt = String(Date.now() - 5000)
  props.onKeyDown(c.ev)
  assert.equal(passed, 1)
  assert.equal(isImeComposing(null), false)

  // Global capture-phase guard
  const listeners = {}
  const doc = { addEventListener: (t, fn, cap) => { assert.equal(cap, true); listeners[t] = fn }, removeEventListener: (t) => delete listeners[t] }
  const off = installGlobalImeGuard(doc)
  const input = { tagName: 'INPUT', dataset: {} }
  listeners.compositionstart({ target: input })
  const ge = { key: 'Enter', target: input, isComposing: false, keyCode: 13, prevented: 0, stopped: 0 }
  ge.preventDefault = () => ge.prevented++
  ge.stopPropagation = () => ge.stopped++
  listeners.keydown(ge)
  assert.equal(ge.prevented, 1)
  assert.equal(ge.stopped, 1)
  off()
  assert.equal(Object.keys(listeners).length, 0)
})

test('IME guard is wired into the inputs listed by the card (existing two composer guards untouched)', () => {
  const files = {
    // #346 移除答题输入框，#350 移除方案批注输入框（都改到许愿台），抽屉只剩发指令这 1 个，仍带 IME 守卫
    'frontend/src/components/TodoDetailDrawer.jsx': 1,
    'frontend/src/components/SchedulesView.jsx': 2,
    'frontend/src/components/AgentsView.jsx': 5,
    'frontend/src/components/DocsMemoriesView.jsx': 4,
  }
  for (const [f, n] of Object.entries(files)) {
    const count = (read(f).match(/\{\.\.\.imeGuardProps\(\)\}/g) || []).length
    assert.ok(count >= n, `${f} has ${count} guarded inputs, expected >= ${n}`)
  }
  const wb = read('frontend/src/components/WorkbenchView.jsx')
  assert.equal((wb.match(/onCompositionStart/g) || []).length >= 2, true)
  assert.match(read('frontend/src/App.jsx'), /installGlobalImeGuard\(document\)/)
})

// Opening tags of the named elements. A tag ends at the first `>` outside braces, so arrow functions in props do not
// cut it short.
function openingTags(src, names) {
  return [...src.matchAll(new RegExp(`<(?:${names.join('|')})\\b`, 'g'))].map(({ index }) => {
    let depth = 0
    let end = index
    for (; end < src.length; end += 1) {
      if (src[end] === '{') depth += 1
      else if (src[end] === '}') depth -= 1
      else if (src[end] === '>' && depth === 0) break
    }
    return src.slice(index, end + 1)
  })
}

test('#346 every text input in the card drawer carries the IME guard', () => {
  const tags = openingTags(read('frontend/src/components/TodoDetailDrawer.jsx'), ['textarea', 'input'])
    .filter(tag => !/\btype="(?:checkbox|radio|file|hidden|range)"/.test(tag))
  assert.ok(tags.some(tag => tag.startsWith('<textarea')), 'the instruction box is still a textarea')
  for (const tag of tags) assert.match(tag, /\{\.\.\.imeGuardProps\(/, `unguarded text input: ${tag}`)
})

test('irreversible deletes go through ConfirmDialog (card / schedule / topic); AgentsView keeps its own two-step', () => {
  const drawer = read('frontend/src/components/TodoDetailDrawer.jsx')
  assert.doesNotMatch(drawer, /onClick=\{\(\) => runAction\('delete'\)\}\s+title/, 'no one-click delete button')
  assert.match(drawer, /onClick=\{\(\) => setConfirmDelete\(true\)\}/)
  assert.match(drawer, /<ConfirmDialog[\s\S]*testId="confirm-delete-todo"/)
  // #45: the backend now stops a running card before deleting it, so the button stays usable and says so.
  assert.match(drawer, /title=\{isRunning \? '删除任务卡（会先停止运行）' : '删除任务卡'\}/, 'running cards are deleted after a stop')
  const sched = read('frontend/src/components/SchedulesView.jsx')
  assert.match(sched, /const ok = await confirm\(\{[\s\S]*testId: 'confirm-delete-schedule'/)
  assert.match(sched, /if \(!ok\) return\s+const id = sch\.id/)
  const app = read('frontend/src/App.jsx')
  assert.match(app, /testId: 'confirm-delete-topic'/)
  assert.match(app, /if \(!ok\) return\s+try \{\s+const res = await rpc\('delete-topic'/)
  const agents = read('frontend/src/components/AgentsView.jsx')
  assert.match(agents, /data-testid="btn-confirm-delete-agent"/)
  const dlg = read('frontend/src/components/ConfirmDialog.jsx')
  assert.match(dlg, /role="alertdialog"/)
  assert.match(dlg, /ref=\{cancelRef\}/, 'focus starts on cancel')
})

test('drawer: kind badge once, commit fact folded into the overview, export button, no 未知 window', () => {
  const src = read('frontend/src/components/TodoDetailDrawer.jsx')
  assert.equal((src.match(/\{kindMeta\.label\}/g) || []).length, 1)
  assert.doesNotMatch(src, /提交与 Worktree/)
  assert.match(src, /data-testid="drawer-commit-fact"/)
  assert.match(src, /data-testid="btn-export-markdown"/)
  assert.match(src, /\{todoContextStatus\.known && \(/)
  assert.match(src, /from '\.\.\/lib\/markdown-export\.js'/)
})

test('app.css stays token-only after #42 additions', () => {
  const css = read('frontend/src/styles/app.css')
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/)
  assert.doesNotMatch(css, /\brgba?\s*\(/)
  assert.match(css, /\.ic-backdrop\.ic-confirm-backdrop \{\s+z-index: 80;/)
})
