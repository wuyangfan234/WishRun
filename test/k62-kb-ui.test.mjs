// @tier unit
// #62 知识库前端治理：归属徽章解析、归属筛选、分页边界、技能账本扁平分页、doctor 折叠，以及预算估算与 prompt 逐字一致。
import { zhSource } from './helpers/zh-source.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_PAGE_SIZE,
  PAGE_SIZES,
  flattenTeamSkills,
  memoryOwnerKey,
  memoryOwnerOptions,
  normalizePageSize,
  pageWindow,
  paginate,
  resolveMemoryOwner,
  shortId,
  splitDoctorChecks,
} from '../frontend/src/lib/kb-governance.js'
import {
  MEMORY_BUDGET_DEFAULTS,
  applyMemoryBudget,
  draftMergedMemory,
  estimateIndexChars,
  memoryIndexLineLength,
  resolveMemoryBudget,
  summarizeMemoryOverview,
} from '../src/shared/memory-budget.mjs'
import { MEMORY_INDEX_SUMMARY_CHARS, formatMemoryIndex } from '../src/core/prompts.mjs'

const root = join(import.meta.dirname, '..')
const read = p => zhSource(readFileSync(join(root, p), 'utf8'))

const projects = [{ id: 'proj-aaa111', name: 'alpha', displayName: 'Alpha 项目' }]
const agents = [{ id: 'agent-builder', name: '主程' }]

test('#62 owner badge: 项目 · name / Agent · name / 全局; unknown id → last 6 chars + warn', () => {
  assert.deepEqual(
    [resolveMemoryOwner({ scope: 'project', scopeId: 'proj-aaa111' }, projects, agents)].map(o => [o.label, o.warn]),
    [['项目 · Alpha 项目', false]],
  )
  assert.equal(resolveMemoryOwner({ scope: 'agent', scopeId: 'agent-builder' }, projects, agents).label, 'Agent · 主程')
  assert.equal(resolveMemoryOwner({ scope: 'global' }, projects, agents).label, '全局')
  const lost = resolveMemoryOwner({ scope: 'project', scopeId: 'proj-deleted-9f3c2a' }, projects, agents)
  assert.equal(lost.label, '项目 · 9f3c2a')
  assert.equal(lost.warn, true)
  assert.equal(shortId('proj-deleted-9f3c2a'), '9f3c2a')
  const legacy = resolveMemoryOwner({ scope: 'chief' }, projects, agents)
  assert.equal(legacy.warn, true, 'legacy scope is flagged: it is not injected')
  assert.equal(resolveMemoryOwner({ scope: 'agent', scopeId: '' }).warn, true)
})

test('#62 owner filter options group by scope+scopeId with counts', () => {
  const mems = [
    { scope: 'project', scopeId: 'proj-aaa111' },
    { scope: 'project', scopeId: 'proj-aaa111' },
    { scope: 'project', scopeId: 'proj-gone00' },
    { scope: 'global' },
  ]
  const opts = memoryOwnerOptions(mems, projects, agents)
  assert.equal(opts[0].value, '')
  assert.deepEqual(opts.slice(1).map(o => o.value), ['project:proj-aaa111', 'global', 'project:proj-gone00'])
  assert.equal(opts[1].label, '项目 · Alpha 项目（2）')
  assert.equal(opts.find(o => o.value === 'project:proj-gone00').warn, true)
  assert.equal(memoryOwnerKey({ scope: 'agent', scopeId: 'x' }), 'agent:x')
})

test('#62 paginate boundaries: default 20, 20/50/100 only, clamps past the end, empty list', () => {
  const list = Array.from({ length: 169 }, (_, i) => i)
  assert.equal(DEFAULT_PAGE_SIZE, 20)
  assert.deepEqual(PAGE_SIZES, [20, 50, 100])
  const p1 = paginate(list, 1)
  assert.equal(p1.items.length, 20)
  assert.equal(p1.pageCount, 9)
  assert.deepEqual([p1.from, p1.to], [1, 20])
  const last = paginate(list, 9)
  assert.equal(last.items.length, 9)
  assert.deepEqual([last.from, last.to], [161, 169])
  assert.equal(paginate(list, 99).page, 9, 'page past the end clamps to the last page')
  assert.equal(paginate(list, 0).page, 1)
  assert.equal(paginate(list, 1, 100).pageCount, 2)
  assert.equal(normalizePageSize(37), 20, 'unknown sizes fall back to 20')
  const empty = paginate([], 3)
  assert.deepEqual([empty.page, empty.pageCount, empty.total, empty.from, empty.to], [1, 1, 0, 0, 0])
  assert.deepEqual(pageWindow(5, 9), [1, '…', 4, 5, 6, '…', 9])
  assert.deepEqual(pageWindow(1, 3), [1, 2, 3])
  assert.deepEqual(pageWindow(1, 4), [1, 2, 3, 4], 'a one-page gap is shown, not hidden behind …')
  assert.deepEqual(pageWindow(1, 9), [1, 2, '…', 9])
  assert.deepEqual(pageWindow(1, 1), [1])
})

test('#62 skill ledger: flattened, searchable, groups without skills kept as notes', () => {
  const groups = [
    { projectId: 'p1', projectName: 'Alpha', branch: 'main', skills: Array.from({ length: 45 }, (_, i) => ({ dir: `s${i}`, name: `skill-${i}`, description: i === 7 ? 'release check' : 'x' })) },
    { projectId: 'p2', projectName: 'Beta', branch: 'main', skills: [] },
    { projectId: 'p3', projectName: 'Gamma', branch: 'main', skills: [], error: 'git failed' },
  ]
  const all = flattenTeamSkills(groups)
  assert.equal(all.total, 45)
  assert.equal(all.rows.length, 45)
  assert.equal(paginate(all.rows, 3).items.length, 5)
  assert.deepEqual(all.notes.map(n => [n.projectName, Boolean(n.error)]), [['Beta', false], ['Gamma', true]])
  assert.deepEqual(flattenTeamSkills(groups, 'RELEASE').rows.map(r => r.skill.name), ['skill-7'])
  assert.equal(flattenTeamSkills(groups, 'alpha').rows.length, 45, 'project name is searchable')
})

test('#62 doctor: passes fold away, warn/fail stay visible', () => {
  const d = splitDoctorChecks([{ id: 'a', status: 'pass' }, { id: 'b', status: 'warn' }, { id: 'c', status: 'fail' }, { id: 'd', status: 'pass' }])
  assert.deepEqual(d.attention.map(c => c.id), ['b', 'c'])
  assert.equal(d.passCount, 2)
  assert.equal(d.total, 4)
})

test('#62 budget estimate equals what formatMemoryIndex really emits (frontend overview = prompt)', () => {
  assert.equal(MEMORY_INDEX_SUMMARY_CHARS, 180)
  const samples = [
    { id: 'm1', scope: 'project', category: 'pitfall', title: 'T', content: 'short' },
    { id: 'm2', scope: 'agent', category: '', title: '长标题'.repeat(20), content: 'y\n\n z '.repeat(200) },
    { id: 'm3', scope: 'chief', title: 'legacy', content: '😀'.repeat(200) },
  ]
  for (const m of samples) assert.equal(memoryIndexLineLength(m), formatMemoryIndex([m]).length, m.id)
  assert.equal(estimateIndexChars(samples), formatMemoryIndex(samples).length)
  assert.deepEqual(MEMORY_BUDGET_DEFAULTS, { maxItems: 40, maxChars: 12000 })
  assert.deepEqual(resolveMemoryBudget({ maxItems: 0 }, {}), { maxItems: 1, maxChars: 12000 }, 'clamped to limits')
  assert.deepEqual(resolveMemoryBudget(null, { INFINITE_CODE_MEMORY_MAX_CHARS: '8000' }), { maxItems: 40, maxChars: 8000 })
  const r = applyMemoryBudget([], {})
  assert.equal(r.truncated, false)
})

test('#62 overview + merge draft', () => {
  const ov = summarizeMemoryOverview([
    { scope: 'global', status: 'approved', id: 'a', title: 'a', content: 'a' },
    { scope: 'project', status: 'approved', archivedAt: 5, id: 'b', title: 'b', content: 'b' },
    { scope: 'chief', status: 'approved', id: 'c', title: 'c', content: 'c' },
    { scope: 'agent', status: 'pending', id: 'd', title: 'd', content: 'd' },
  ])
  assert.deepEqual(ov.byScope, { global: 1, project: 1, agent: 1, other: 1 })
  assert.equal(ov.archived, 1)
  assert.equal(ov.injectable, 1, 'only approved, unarchived, known scope')
  assert.equal(draftMergedMemory([{ id: 'x' }]), null, 'needs two')
  const d = draftMergedMemory([
    { id: 'old', scope: 'project', scopeId: 'p1', category: 'decision', title: 'Old', content: 'o', updatedAt: 1 },
    { id: 'new', scope: 'project', scopeId: 'p2', category: 'pitfall', title: 'New', content: 'n', updatedAt: 2 },
  ])
  assert.deepEqual(d.mergedFrom, ['new', 'old'])
  assert.equal(d.category, 'pitfall')
  assert.equal(d.scope, 'project')
  assert.equal(d.scopeId, 'p2', 'mixed scopes never widen to global')
  assert.equal(d.mixedScope, true)
  assert.ok(d.content.includes('（来源 old）') && d.content.includes('（来源 new）'))
})

test('#62 views wire the governance pieces (badge, owner filter, archive tab, merge, pagers)', () => {
  const kb = read('frontend/src/components/DocsMemoriesView.jsx')
  assert.doesNotMatch(kb, /function scopeLabel/, 'type-only scope label is gone')
  assert.match(kb, /<OwnerBadge owner=\{owner\} \/>/)
  assert.match(kb, /data-testid="kb-filter-owner"/)
  assert.match(kb, /\{ value: 'archived', label: '已归档' \}/)
  assert.match(kb, /rpc\('list-memories', \{ archived: 'include' \}\)/)
  assert.match(kb, /rpc\('save-memory', \{ id: m\.id, archived \}\)/)
  assert.match(kb, /mergedFrom: mergeDraft\.mergedFrom/)
  assert.match(kb, /useState\('keep'\)/, 'merge keeps sources by default')
  assert.match(kb, /testId="kb-memory-pager"/)
  assert.match(kb, /testId="kb-document-pager"/)
  assert.match(kb, /docPaged\.items\.map/)
  const diag = read('frontend/src/components/DiagnosticsView.jsx')
  assert.match(diag, /testId="skill-ledger-pager"/)
  assert.match(diag, /data-testid="skill-ledger-search"/)
  assert.match(diag, /data-testid="doctor-toggle"/)
  const css = read('frontend/src/styles/app.css')
  const k62 = css.slice(css.indexOf('#62 Knowledge governance'), css.indexOf('#81 Mobile touch targets'))
  assert.ok(k62.length > 100, '#62 block sits before #81')
  assert.doesNotMatch(k62, /#[0-9a-fA-F]{3,8}\b|rgba?\(/, 'colours are tokens only')
})
